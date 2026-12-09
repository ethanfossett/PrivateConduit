import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatError } from "../../../src/lib/chat/errors.js";

const { execFileMock, existsSyncMock } = vi.hoisted(() => ({
	execFileMock: vi.fn(),
	existsSyncMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
	execFile: execFileMock,
}));

vi.mock("node:fs", () => ({
	existsSync: existsSyncMock,
}));

import {
	extractPdf,
	pdfAvailable,
	pdfOcrAvailable,
	pdfPageTextLimit,
	recognizePdfPage,
	renderPdfPage,
} from "../../../src/lib/chat/pdf.js";

type ExecCallback = (error: Error | null, stdout: Buffer) => void;

function createMockChild() {
	const stdin = Object.assign(new EventEmitter(), {
		written: undefined as Buffer | undefined,
		end(data?: Buffer) {
			stdin.written = data;
		},
	});
	return { stdin };
}

describe("pdf availability and limits", () => {
	beforeEach(() => {
		execFileMock.mockReset();
		existsSyncMock.mockReset();
	});

	it("checks all required sandbox and poppler binaries in pdfAvailable()", () => {
		existsSyncMock.mockReturnValue(true);
		expect(pdfAvailable()).toBe(true);

		const required = [
			"/usr/bin/bwrap",
			"/usr/bin/prlimit",
			"/usr/bin/pdfinfo",
			"/usr/bin/pdftotext",
			"/usr/bin/pdftoppm",
		];
		for (const missing of required) {
			existsSyncMock.mockImplementation((p: string) => p !== missing);
			expect(pdfAvailable(), `missing ${missing}`).toBe(false);
		}
	});

	it("checks tesseract binary and eng.traineddata in pdfOcrAvailable()", () => {
		existsSyncMock.mockReturnValue(true);
		expect(pdfOcrAvailable()).toBe(true);

		existsSyncMock.mockImplementation(
			(p: string) => p !== "/usr/bin/tesseract",
		);
		expect(pdfOcrAvailable()).toBe(false);

		existsSyncMock.mockImplementation(
			(p: string) =>
				p !== "/usr/share/tesseract-ocr/5/tessdata/eng.traineddata",
		);
		expect(pdfOcrAvailable()).toBe(false);
	});

	it("computes pdfPageTextLimit accurately", () => {
		expect(pdfPageTextLimit(1)).toBe(16_000);
		expect(pdfPageTextLimit(30)).toBe(16_000);
		expect(pdfPageTextLimit(100)).toBe(4_800);
		expect(pdfPageTextLimit(200)).toBe(2_400);
	});
});

describe("pdf sandboxed execution, concurrency cap, and sanitization", () => {
	const pendingCallbacks: Array<() => void> = [];

	beforeEach(() => {
		execFileMock.mockReset();
		existsSyncMock.mockReset();
		existsSyncMock.mockReturnValue(true);
	});

	afterEach(() => {
		while (pendingCallbacks.length > 0) {
			pendingCallbacks.pop()?.();
		}
	});

	it("invokes prlimit + bwrap with exact sandbox flags, limits, and handles early stdin errors", async () => {
		const child = createMockChild();
		execFileMock.mockImplementation(
			(_file: string, _args: string[], _opts: unknown, cb: ExecCallback) => {
				queueMicrotask(() => {
					child.stdin.emit("error", new Error("EPIPE"));
					cb(null, Buffer.from("png-bytes"));
				});
				return child;
			},
		);

		const input = Buffer.from("%PDF-1.7 sample");
		const output = await renderPdfPage(input, 3, 1800);
		expect(output.toString()).toBe("png-bytes");
		expect(child.stdin.written).toBe(input);

		expect(execFileMock).toHaveBeenCalledTimes(1);
		const firstCall = execFileMock.mock.calls[0];
		if (!firstCall) throw new Error("expected execFile call");
		const [bin, args, opts] = firstCall;
		expect(bin).toBe("/usr/bin/prlimit");
		expect(args).toEqual(
			expect.arrayContaining([
				"--as=805306368",
				"--cpu=12",
				"/usr/bin/bwrap",
				"--unshare-all",
				"--die-with-parent",
				"--new-session",
				"--clearenv",
				"/usr/bin/pdftoppm",
				"-png",
				"-singlefile",
				"-scale-to",
				"1800",
				"-f",
				"3",
				"-l",
				"3",
				"-",
			]),
		);
		expect(opts).toEqual({
			encoding: "buffer",
			maxBuffer: 8 * 1024 * 1024,
			timeout: 15_000,
		});
	});

	it("sanitizes timeout, maxBuffer, and corrupt-PDF errors without leaking stderr or paths", async () => {
		const errors = [
			Object.assign(new Error("Command timed out: /secret/path"), {
				code: "ETIMEDOUT",
				killed: true,
			}),
			Object.assign(new Error("stdout maxBuffer length exceeded"), {
				code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
			}),
			new Error("Syntax Error: Incorrect password for /home/user/private.pdf"),
		];
		for (const err of errors) {
			execFileMock.mockImplementationOnce(
				(_f: string, _a: string[], _o: unknown, cb: ExecCallback) => {
					queueMicrotask(() => cb(err, Buffer.alloc(0)));
					return createMockChild();
				},
			);
			const caught = await renderPdfPage(Buffer.from("%PDF-1.7"), 1).catch(
				(e: unknown) => e,
			);
			expect(caught).toBeInstanceOf(ChatError);
			expect((caught as ChatError).status).toBe(422);
			expect((caught as ChatError).message).toBe(
				"The PDF could not be processed. Check that it opens without a password.",
			);
		}
	});

	it("enforces module concurrency limit of 2 (429) and frees slot after completion or error", async () => {
		const resolvers: ExecCallback[] = [];
		execFileMock.mockImplementation(
			(_f: string, _a: string[], _o: unknown, cb: ExecCallback) => {
				resolvers.push(cb);
				pendingCallbacks.push(() => cb(null, Buffer.alloc(0)));
				return createMockChild();
			},
		);

		const p1 = renderPdfPage(Buffer.from("%PDF-1"), 1);
		const p2 = renderPdfPage(Buffer.from("%PDF-2"), 1);

		// 3rd concurrent call rejects synchronously with 429
		expect(() => renderPdfPage(Buffer.from("%PDF-3"), 1)).toThrow(ChatError);
		try {
			renderPdfPage(Buffer.from("%PDF-3"), 1);
		} catch (err) {
			expect((err as ChatError).status).toBe(429);
		}

		// Failing one slot still decrements active count
		resolvers[0]?.(new Error("corrupt"), Buffer.alloc(0));
		pendingCallbacks.shift();
		await expect(p1).rejects.toThrow(ChatError);

		// Now a 3rd call is accepted
		const p3 = renderPdfPage(Buffer.from("%PDF-3"), 1);
		resolvers[1]?.(null, Buffer.from("ok-2"));
		resolvers[2]?.(null, Buffer.from("ok-3"));
		pendingCallbacks.length = 0;
		expect((await p2).toString()).toBe("ok-2");
		expect((await p3).toString()).toBe("ok-3");
	});

	it("extractPdf validates %PDF- header, page count bounds (1..200), splitting, padding, and truncation", async () => {
		// Non-PDF rejected before calling execFile
		const nonPdfErr = await extractPdf(Buffer.from("NOT-A-PDF")).catch(
			(e: unknown) => e,
		);
		expect(nonPdfErr).toBeInstanceOf(ChatError);
		expect((nonPdfErr as ChatError).status).toBe(415);
		expect(execFileMock).not.toHaveBeenCalled();

		// Invalid page counts (missing, 0, 201) rejected with 422 before pdftotext
		for (const infoText of ["Title: Foo\n", "Pages: 0\n", "Pages: 201\n"]) {
			execFileMock.mockImplementationOnce(
				(_f: string, _a: string[], _o: unknown, cb: ExecCallback) => {
					queueMicrotask(() => cb(null, Buffer.from(infoText)));
					return createMockChild();
				},
			);
			const err = await extractPdf(Buffer.from("%PDF-1.7")).catch(
				(e: unknown) => e,
			);
			expect(err).toBeInstanceOf(ChatError);
			expect((err as ChatError).status).toBe(422);
			expect(execFileMock).toHaveBeenCalledTimes(1);
			execFileMock.mockReset();
		}

		// Valid 3-page PDF: trims, pads missing 3rd page, and slices to pdfPageTextLimit
		execFileMock
			.mockImplementationOnce(
				(_f: string, _a: string[], _o: unknown, cb: ExecCallback) => {
					queueMicrotask(() => cb(null, Buffer.from("Pages:          3\n")));
					return createMockChild();
				},
			)
			.mockImplementationOnce(
				(_f: string, _a: string[], _o: unknown, cb: ExecCallback) => {
					queueMicrotask(() =>
						cb(null, Buffer.from(`  ${"A".repeat(17_000)}  \f  Page Two \f`)),
					);
					return createMockChild();
				},
			);
		const pages = await extractPdf(Buffer.from("%PDF-1.7"));
		expect(pages).toHaveLength(3);
		expect(pages[0]).toBe("A".repeat(16_000));
		expect(pages[1]).toBe("Page Two");
		expect(pages[2]).toBe("");
	});

	it("recognizePdfPage checks OCR availability (503), invokes render(2200) + tesseract, and handles empty/error OCR", async () => {
		existsSyncMock.mockReturnValue(false);
		const unavail = await recognizePdfPage(Buffer.from("%PDF-1.7"), 1).catch(
			(e: unknown) => e,
		);
		expect(unavail).toBeInstanceOf(ChatError);
		expect((unavail as ChatError).status).toBe(503);
		expect(execFileMock).not.toHaveBeenCalled();

		// Available -> renders at 2200 and runs tesseract
		existsSyncMock.mockReturnValue(true);
		execFileMock
			.mockImplementationOnce(
				(_f: string, args: string[], _o: unknown, cb: ExecCallback) => {
					expect(args).toContain("2200");
					queueMicrotask(() => cb(null, Buffer.from("rendered-png")));
					return createMockChild();
				},
			)
			.mockImplementationOnce(
				(_f: string, args: string[], _o: unknown, cb: ExecCallback) => {
					expect(args.slice(-7)).toEqual([
						"/usr/bin/tesseract",
						"stdin",
						"stdout",
						"--tessdata-dir",
						"/usr/share/tesseract-ocr/5/tessdata",
						"-l",
						"eng",
					]);
					queueMicrotask(() => cb(null, Buffer.from("  Recognized text\f\n ")));
					return createMockChild();
				},
			);
		expect(await recognizePdfPage(Buffer.from("%PDF-1.7"), 2)).toBe(
			"Recognized text",
		);

		// Empty OCR result -> 422
		execFileMock
			.mockImplementationOnce(
				(_f: string, _a: string[], _o: unknown, cb: ExecCallback) => {
					queueMicrotask(() => cb(null, Buffer.from("png")));
					return createMockChild();
				},
			)
			.mockImplementationOnce(
				(_f: string, _a: string[], _o: unknown, cb: ExecCallback) => {
					queueMicrotask(() => cb(null, Buffer.from(" \f \n ")));
					return createMockChild();
				},
			);
		const emptyErr = await recognizePdfPage(Buffer.from("%PDF-1.7"), 1).catch(
			(e: unknown) => e,
		);
		expect(emptyErr).toBeInstanceOf(ChatError);
		expect((emptyErr as ChatError).status).toBe(422);
		expect((emptyErr as ChatError).message).toContain("found no text");

		// Tesseract failure -> 422 with OCR-specific sanitized message
		execFileMock
			.mockImplementationOnce(
				(_f: string, _a: string[], _o: unknown, cb: ExecCallback) => {
					queueMicrotask(() => cb(null, Buffer.from("png")));
					return createMockChild();
				},
			)
			.mockImplementationOnce(
				(_f: string, _a: string[], _o: unknown, cb: ExecCallback) => {
					queueMicrotask(() =>
						cb(new Error("tesseract internal crash /secret"), Buffer.alloc(0)),
					);
					return createMockChild();
				},
			);
		const ocrErr = await recognizePdfPage(Buffer.from("%PDF-1.7"), 1).catch(
			(e: unknown) => e,
		);
		expect(ocrErr).toBeInstanceOf(ChatError);
		expect((ocrErr as ChatError).status).toBe(422);
		expect((ocrErr as ChatError).message).toBe(
			"Local OCR could not read this page. Try a clearer scan.",
		);
	});
});
