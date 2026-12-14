import { describe, expect, it } from "vitest";
import { mapQuestionFields } from "../../../src/lib/bridges/question-bridge.js";

describe("bridges/question-bridge — mapQuestionFields", () => {
	it("maps a single-select question with default custom=true and multiSelect=false", () => {
		const result = mapQuestionFields([
			{
				question: "Which package manager?",
				header: "Setup",
				options: [
					{ label: "pnpm", description: "Fast, disk-efficient" },
					{ label: "npm", description: "Default Node manager" },
				],
			},
		]);

		expect(result).toEqual([
			{
				question: "Which package manager?",
				header: "Setup",
				options: [
					{ label: "pnpm", description: "Fast, disk-efficient" },
					{ label: "npm", description: "Default Node manager" },
				],
				multiSelect: false,
				custom: true,
			},
		]);
	});

	it("maps a multi-select question with explicit custom=false", () => {
		const result = mapQuestionFields([
			{
				question: "Select target environments",
				header: "Targets",
				multiple: true,
				custom: false,
				options: [
					{ label: "staging", description: "Pre-production" },
					{ label: "prod", description: "Production" },
				],
			},
		]);

		expect(result).toEqual([
			{
				question: "Select target environments",
				header: "Targets",
				options: [
					{ label: "staging", description: "Pre-production" },
					{ label: "prod", description: "Production" },
				],
				multiSelect: true,
				custom: false,
			},
		]);
	});

	it("preserves v2 key and fieldType when present and omits them when absent", () => {
		const result = mapQuestionFields([
			{
				question: "Enter commit message",
				header: "Commit",
				key: "commit_msg",
				fieldType: "text",
				options: [],
			},
			{
				question: "Proceed?",
				header: "Confirm",
				options: [{ label: "Yes" }],
			},
		]);

		expect(result[0]).toEqual({
			question: "Enter commit message",
			header: "Commit",
			options: [],
			multiSelect: false,
			custom: true,
			key: "commit_msg",
			fieldType: "text",
		});
		expect(result[1]).toEqual({
			question: "Proceed?",
			header: "Confirm",
			options: [{ label: "Yes", description: "" }],
			multiSelect: false,
			custom: true,
		});
		expect("key" in (result[1] ?? {})).toBe(false);
		expect("fieldType" in (result[1] ?? {})).toBe(false);
	});

	it("handles empty question list", () => {
		expect(mapQuestionFields([])).toEqual([]);
	});

	it("gracefully normalizes malformed/partial question and option payloads", () => {
		const result = mapQuestionFields([
			{},
			{
				question: "Sparse options",
				options: [{}, { label: "OnlyLabel" }, { description: "OnlyDesc" }],
			},
		]);

		expect(result).toEqual([
			{
				question: "",
				header: "",
				options: [],
				multiSelect: false,
				custom: true,
			},
			{
				question: "Sparse options",
				header: "",
				options: [
					{ label: "", description: "" },
					{ label: "OnlyLabel", description: "" },
					{ label: "", description: "OnlyDesc" },
				],
				multiSelect: false,
				custom: true,
			},
		]);
	});
});
