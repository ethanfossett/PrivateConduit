import type { HLJSApi, LanguageFn } from "highlight.js";

/**
 * Lightweight core highlight.js loader.
 *
 * Registers ~20 common languages instead of bundling all 192 languages (~969 KB),
 * and supports lazy on-demand registration for additional languages.
 */
let pending: Promise<HLJSApi> | undefined;

const EXTRA_LANGUAGE_LOADERS: Record<
	string,
	() => Promise<{ default: LanguageFn }>
> = {
	ruby: () => import("highlight.js/lib/languages/ruby"),
	rb: () => import("highlight.js/lib/languages/ruby"),
	php: () => import("highlight.js/lib/languages/php"),
	swift: () => import("highlight.js/lib/languages/swift"),
	kotlin: () => import("highlight.js/lib/languages/kotlin"),
	kt: () => import("highlight.js/lib/languages/kotlin"),
	lua: () => import("highlight.js/lib/languages/lua"),
};

const EXTRA_CANONICAL: Record<string, string> = {
	rb: "ruby",
	kt: "kotlin",
};

async function initCoreHighlighter(): Promise<HLJSApi> {
	const [
		{ default: hljs },
		{ default: javascript },
		{ default: typescript },
		{ default: python },
		{ default: bash },
		{ default: shell },
		{ default: json },
		{ default: yaml },
		{ default: css },
		{ default: scss },
		{ default: xml },
		{ default: sql },
		{ default: go },
		{ default: rust },
		{ default: markdown },
		{ default: diff },
		{ default: ini },
		{ default: dockerfile },
		{ default: c },
		{ default: cpp },
		{ default: java },
	] = await Promise.all([
		import("highlight.js/lib/core"),
		import("highlight.js/lib/languages/javascript"),
		import("highlight.js/lib/languages/typescript"),
		import("highlight.js/lib/languages/python"),
		import("highlight.js/lib/languages/bash"),
		import("highlight.js/lib/languages/shell"),
		import("highlight.js/lib/languages/json"),
		import("highlight.js/lib/languages/yaml"),
		import("highlight.js/lib/languages/css"),
		import("highlight.js/lib/languages/scss"),
		import("highlight.js/lib/languages/xml"),
		import("highlight.js/lib/languages/sql"),
		import("highlight.js/lib/languages/go"),
		import("highlight.js/lib/languages/rust"),
		import("highlight.js/lib/languages/markdown"),
		import("highlight.js/lib/languages/diff"),
		import("highlight.js/lib/languages/ini"),
		import("highlight.js/lib/languages/dockerfile"),
		import("highlight.js/lib/languages/c"),
		import("highlight.js/lib/languages/cpp"),
		import("highlight.js/lib/languages/java"),
	]);

	hljs.registerLanguage("javascript", javascript);
	hljs.registerLanguage("typescript", typescript);
	hljs.registerLanguage("python", python);
	hljs.registerLanguage("bash", bash);
	hljs.registerLanguage("shell", shell);
	hljs.registerLanguage("json", json);
	hljs.registerLanguage("yaml", yaml);
	hljs.registerLanguage("css", css);
	hljs.registerLanguage("scss", scss);
	hljs.registerLanguage("xml", xml);
	hljs.registerLanguage("sql", sql);
	hljs.registerLanguage("go", go);
	hljs.registerLanguage("rust", rust);
	hljs.registerLanguage("markdown", markdown);
	hljs.registerLanguage("diff", diff);
	hljs.registerLanguage("ini", ini);
	hljs.registerLanguage("dockerfile", dockerfile);
	hljs.registerLanguage("c", c);
	hljs.registerLanguage("cpp", cpp);
	hljs.registerLanguage("java", java);

	hljs.registerAliases(["svelte", "vue", "html", "svg"], {
		languageName: "xml",
	});
	hljs.registerAliases(["toml"], { languageName: "ini" });
	hljs.registerAliases(["js", "jsx", "mjs", "cjs"], {
		languageName: "javascript",
	});
	hljs.registerAliases(["ts", "tsx", "mts", "cts"], {
		languageName: "typescript",
	});
	hljs.registerAliases(["py"], { languageName: "python" });
	hljs.registerAliases(["sh", "zsh"], { languageName: "bash" });
	hljs.registerAliases(["yml"], { languageName: "yaml" });
	hljs.registerAliases(["md"], { languageName: "markdown" });
	hljs.registerAliases(["docker"], { languageName: "dockerfile" });

	return hljs;
}

export async function loadHighlighter(): Promise<HLJSApi> {
	pending ??= initCoreHighlighter().catch((error: unknown) => {
		pending = undefined;
		throw error;
	});
	return pending;
}

/**
 * Load the core highlighter and, if `language` is an optional on-demand
 * language not in the core set, dynamically register it.
 */
export async function loadHighlighterForLanguage(
	language: string,
): Promise<HLJSApi> {
	const hljs = await loadHighlighter();
	const normalized = language.trim().toLowerCase();
	if (!normalized || hljs.getLanguage(normalized)) {
		return hljs;
	}
	const loader = EXTRA_LANGUAGE_LOADERS[normalized];
	if (loader) {
		try {
			const { default: langFn } = await loader();
			const canonical = EXTRA_CANONICAL[normalized] ?? normalized;
			hljs.registerLanguage(canonical, langFn);
			if (canonical !== normalized) {
				hljs.registerAliases([normalized], { languageName: canonical });
			}
		} catch {
			// Fall back to plain code when optional language fails to load
		}
	}
	return hljs;
}
