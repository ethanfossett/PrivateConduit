import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [root, sha] = process.argv.slice(2);
if (!root || !/^[a-f0-9]{40}$/.test(sha ?? ""))
	throw new Error("Missing release identity");

for (const channel of ["production", "testing"]) {
	const target = join(root, channel);
	const name =
		channel === "testing" ? "Private Conduit Test" : "Private Conduit";
	await mkdir(target);
	await cp(join(root, "source", "dist"), join(target, "dist"), {
		recursive: true,
	});
	await symlink("../source/node_modules", join(target, "node_modules"), "dir");
	await cp(join(root, "source", "package.json"), join(target, "package.json"));
	const frontend = join(target, "dist", "frontend");
	const indexFile = join(frontend, "index.html");
	const raw = await readFile(indexFile, "utf8");
	const manifestLink = raw.match(/rel="manifest" href="([^"]+)"/);
	if (!manifestLink?.[1]?.startsWith("/assets/"))
		throw new Error("Built manifest link missing");
	const manifest = JSON.parse(
		await readFile(join(frontend, manifestLink[1]), "utf8"),
	);
	manifest.name = name;
	manifest.short_name = channel === "testing" ? "PC Test" : "Private Conduit";
	if (channel === "testing") manifest.id = "/privateconduit-testing";
	await writeFile(
		join(frontend, "manifest.webmanifest"),
		JSON.stringify(manifest),
	);
	const html = raw
		.replace(manifestLink[0], 'rel="manifest" href="/manifest.webmanifest"')
		.replace(/<title>[^<]*<\/title>/, `<title>${name}</title>`)
		.replace(
			/(name="apple-mobile-web-app-title" content=")[^"]*"/,
			`$1${name}"`,
		);
	const banner =
		channel === "testing"
			? `<div role="status" style="position:fixed;right:0;bottom:0;z-index:600;pointer-events:none;padding:2px 7px 2px 9px;border-radius:7px 0 0 0;color:#171717;background:#f1c278;font:600 11px system-ui">Testing · ${sha.slice(0, 8)}</div>`
			: "";
	await writeFile(indexFile, html.replace("</body>", `${banner}</body>`));
	await writeFile(
		join(frontend, "release.json"),
		JSON.stringify({ channel, name, commit: sha }),
	);
}
