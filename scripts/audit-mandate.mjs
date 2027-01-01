#!/usr/bin/env node
/**
 * Mandate audit (npm run audit:mandate), required by plan revision 2 (critic F4)
 * and docs/architecture.md 9.4.
 *
 * Deterministic, offline check with two phases:
 *   1. source scan of src/, tests/, scripts/, bin/ and
 *      opencode-vibe-provider/{src,scripts}/ for forbidden patterns:
 *      direct Mistral API hosts/SDKs, API-key handling, Vibe credential reads,
 *      keyring modules, shell-string execution, network modules/servers.
 *      One narrow exception (Phase 2, R12/D2): the read-only ACP extension
 *      methods `_identity/read` and `_account/read` - and the budget field
 *      literals they decode - are permitted only in
 *      opencode-vibe-provider/src/billing.ts, which derives an in-memory
 *      balance and never logs, persists or forwards the raw answers.
 *      A second exception (owner decision OD-1, 2026-12-31): the files in
 *      VIBE_HOME_FILES may locate the Vibe home, and only the non-credential
 *      files in VIBE_HOME_READS may be opened there;
 *   2. manifest checks for the root package and opencode-vibe-provider:
 *      dependency allowlists (docs/architecture.md 5.1), ESM, the declared
 *      engines.node floor, the dist/ bin entries, and committed lockfiles.
 *
 * Exit codes: 0 clean, 1 violations found, 2 internal error.
 * `--root <dir>` audits another tree (used by fixture tests).
 *
 * Exemptions: a line containing "audit-mandate:allow" is skipped. That marker
 * exists only for decoy fixtures (for example a temp ~/.vibe/.env planted by a
 * unit test to prove it is never opened) and must carry a justification comment.
 * This file itself is excluded so its pattern list cannot match itself.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SELF_PATH = fileURLToPath(import.meta.url);
const SCAN_DIRS = [
  "src",
  "tests",
  "scripts",
  "bin",
  "opencode-vibe-provider/src",
  "opencode-vibe-provider/scripts",
];

/**
 * R12/D2 exception: account-metadata reads live in exactly one file. The
 * method literals and the decoded budget field names may not appear in
 * any other scanned source (tests under opencode-vibe-provider/tests are
 * not scanned sources; their fixtures are data, not production reads).
 */
const BILLING_FILE = "opencode-vibe-provider/src/billing.ts";
const BILLING_LITERAL_RE = /_(?:identity|account)\/read|paygEnabled|usagePercentage/;
const BILLING_ALLOWED_RE = new RegExp(
  `^${BILLING_FILE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
);

/**
 * Phase 3 (R15) bridge exception: `node:net` and a local `listen()` are
 * permitted only for the host-tool bridge's Unix-socket/named-pipe IPC
 * endpoint (no TCP, no network exposure) in these two files. Mirrored by
 * eslint.config.mjs (`bridgeRules`).
 */
const BRIDGE_FILES = new Set([
  "opencode-vibe-provider/src/bridge.ts",
  "opencode-vibe-provider/src/bridge.mjs",
]);

/**
 * OD-1 exception: production code that may locate the Vibe home, and the only
 * files it may name there (model metadata, plus AGENTS.md for the instruction
 * comparison). Tests are exempt because they only plant decoy homes.
 */
const VIBE_HOME_FILES = new Set([
  "src/config/paths.ts", // refuses a config directory inside it
  "src/process/env.ts", // the one resolver
  "src/vibe/index.ts", // exports the resolver
  "opencode-vibe-provider/src/discovery.ts",
  "opencode-vibe-provider/src/instructions.ts",
  "opencode-vibe-provider/src/limits.ts",
  "scripts/perf-baseline-bench.mjs", // points at a throwaway home
]);
const VIBE_HOME_READS = new Set([
  "AGENTS.md",
  "config.toml",
  "managed_config_cache.json",
  "model_catalog_cache.json",
]);
const VIBE_HOME_RE = /\bVIBE_HOME\b|\bvibeHome(?:Dir)?\b|["']\.vibe(?=["'\\/])|\}[\\/]\.vibe\b/;
const VIBE_HOME_JOIN_RE = /\b(?:join|resolve)\(\s*(?:\w+\.)?vibeHome(?:Dir\([^)]*\))?\s*,\s*([^)]*)\)/g;
const SKIP_DIR_NAMES = new Set(["node_modules", "dist", "coverage", ".git"]);
const TEXT_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".md"]);
const ALLOW_MARKER = "audit-mandate:allow";

const FORBIDDEN_PATTERNS = [
  { id: "mistral-api-host", re: /api\.mistral\.ai/i, message: "direct Mistral API host" },
  { id: "mistral-api-path", re: /mistral\.ai[\\/]api/i, message: "direct Mistral API endpoint" },
  { id: "mistral-sdk", re: /@mistralai\b/, message: "Mistral SDK dependency or import" },
  { id: "mistral-api-key", re: /\bMISTRAL_API_KEY\b/, message: "API key handling" },
  { id: "vibe-env-file", re: /\.vibe[\\/]\.env\b/, message: "read of the Vibe .env file" },
  { id: "vibe-home", re: /~[\\/]\.vibe\b/, message: "read of the Vibe home directory" },
  {
    id: "vibe-credential-file",
    re: /\b(?:oidc_tokens|mcp_oauth_tokens|auth_mechanism|api_key_scope)\b/,
    message: "Vibe credential file",
  },
  {
    id: "credential-store",
    re: /\b(?:keytar|keyring|libsecret|secret-tool)\b/,
    message: "credential store / keyring access",
  },
  {
    id: "shell-exec-sync",
    re: /\b(?:execSync|execFileSync)\s*\(/,
    message: "synchronous shell execution; use spawn with an argument array",
  },
  {
    id: "shell-exec-file",
    re: /(?:^|[^.\w])execFile\s*\(/,
    message: "shell execution; use spawn with an argument array",
  },
  {
    id: "shell-exec",
    re: /(?:^|[^.\w])exec\s*\(/,
    message: "shell execution; use spawn with an argument array",
  },
  { id: "network-module", re: /\bnode:(?:http|https|net)\b/, message: "network module" },
  {
    id: "network-import",
    re: /(?:from|import\s*\()\s*["'](?:http|https|net)["']/,
    message: "network client/server import",
  },
  { id: "network-listen", re: /\.listen\s*\(/, message: "network server listen() call" },
];

/**
 * Manifest checks. The provider is a separate package with its own lockfile
 * and dependency surface, so it gets the same checks as the root instead of
 * being able to add a dependency outside the allowlist.
 */
const ROOT_MANIFEST = {
  path: "package.json",
  // Full rename to the publishable root package identity.
  expectedName: "vibe-acp-client",
  requirePublic: true,
  minNodeMajor: 22,
  bins: { required: ["vibe-acp-client"], allowed: ["vibe-acp-client"] },
  requireFacadeDependency: false,
  lockfile: "package-lock.json",
  allowlist: {
    dependencies: new Set([
      "@agentclientprotocol/sdk",
      "diff",
      "zod",
    ]),
    devDependencies: new Set([
      "@types/node",
      "@typescript-eslint/eslint-plugin",
      "@typescript-eslint/parser",
      "eslint",
      "typescript",
      "vitest",
    ]),
  },
};

const PROVIDER_MANIFEST = {
  path: "opencode-vibe-provider/package.json",
  expectedName: "opencode-vibe-provider",
  requirePublic: true,
  minNodeMajor: 22,
  bins: { required: ["vibe-provider-trace"], allowed: ["vibe-provider-trace"] },
  requireFacadeDependency: true,
  lockfile: "opencode-vibe-provider/package-lock.json",
  allowlist: {
    dependencies: new Set([
      // The provider consumes the published root facade by caret semver range.
      "vibe-acp-client",
      // Required OpenCode v2 host packages.
      "@opencode/client",
      "@opencode/plugin",
    ]),
    devDependencies: new Set([
      "@ai-sdk/provider",
      "@types/node",
      "typescript",
      "vitest",
    ]),
  },
};

const MANIFESTS = [ROOT_MANIFEST, PROVIDER_MANIFEST];

function toDisplayPath(absolutePath, root = PROJECT_ROOT) {
  return relative(root, absolutePath).split(sep).join("/");
}

function collectFiles(absoluteDir, output) {
  let entries;
  try {
    entries = readdirSync(absoluteDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      collectFiles(join(absoluteDir, entry.name), output);
      continue;
    }
    if (!entry.isFile()) continue;
    const absolutePath = join(absoluteDir, entry.name);
    if (absolutePath === SELF_PATH) continue;
    if (!TEXT_EXTENSIONS.has(extname(entry.name))) continue;
    output.push(absolutePath);
  }
}

function scanSources(root) {
  const files = [];
  for (const dir of SCAN_DIRS) {
    collectFiles(join(root, dir), files);
  }
  files.sort();

  const hits = [];
  let scannedBytes = 0;
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    scannedBytes += text.length;
    const displayPath = toDisplayPath(file, root);
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.includes(ALLOW_MARKER)) continue;
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (
          (pattern.id === "network-module" ||
            pattern.id === "network-listen" ||
            pattern.id === "network-import") &&
          BRIDGE_FILES.has(displayPath)
        ) {
          continue;
        }
        if (!pattern.re.test(line)) continue;
        hits.push({
          file: displayPath,
          line: index + 1,
          id: pattern.id,
          message: pattern.message,
          text: line.trim(),
        });
      }
      if (
        BILLING_LITERAL_RE.test(line) &&
        !BILLING_ALLOWED_RE.test(displayPath)
      ) {
        hits.push({
          file: displayPath,
          line: index + 1,
          id: "billing-read-outside-allowlist",
          message:
            "account metadata reads (_identity/read, _account/read, budget fields) are permitted only in opencode-vibe-provider/src/billing.ts (R12/D2)",
          text: line.trim(),
        });
      }
      if (displayPath.startsWith("tests/")) continue;
      if (VIBE_HOME_RE.test(line) && !VIBE_HOME_FILES.has(displayPath)) {
        hits.push({
          file: displayPath,
          line: index + 1,
          id: "vibe-home-outside-allowlist",
          message: "only the files in VIBE_HOME_FILES may locate the Vibe home (OD-1)",
          text: line.trim(),
        });
      }
      for (const [, name] of line.matchAll(VIBE_HOME_JOIN_RE)) {
        if (VIBE_HOME_READS.has(name.replace(/^["']|["']$/g, ""))) continue;
        hits.push({
          file: displayPath,
          line: index + 1,
          id: "vibe-home-file",
          message: `${name} is not an approved file in the Vibe home (OD-1)`,
          text: line.trim(),
        });
      }
    }
  }
  return { files, hits, scannedBytes };
}

function readManifest(root, config) {
  const manifestPath = join(root, config.path);
  if (!existsSync(manifestPath)) {
    throw new Error(`${config.path} not found`);
  }
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

function checkManifest(manifest, config, root) {
  const failures = [];
  const label = config.path;

  if (manifest.name !== config.expectedName) {
    failures.push(
      `${label}: name must be "${config.expectedName}" (found "${String(manifest.name)}")`,
    );
  }

  if (config.requirePublic && manifest.private === true) {
    failures.push(`${label}: must not set "private": true (package is published)`);
  }

  if (manifest.type !== "module") {
    failures.push(`${label}: "type" must be "module" (ESM runtime is locked)`);
  }

  const nodeRange = typeof manifest.engines?.node === "string" ? manifest.engines.node : "";
  const nodeMajor = /^>=\s*(\d+)/.exec(nodeRange);
  if (nodeMajor === null || Number(nodeMajor[1]) < config.minNodeMajor) {
    failures.push(
      `${label}: engines.node must require >=${config.minNodeMajor} (found "${nodeRange}")`,
    );
  }

  if (config.bins !== null) {
    const bins = manifest.bin;
    if (bins === null || typeof bins !== "object" || Array.isArray(bins)) {
      failures.push(`${label}: bin map is missing`);
    } else {
      for (const name of config.bins.required) {
        const target = bins[name];
        if (typeof target !== "string" || !/^(?:\.\/)?dist\/(?!.*\.\.)/.test(target)) {
          failures.push(`${label}: bin.${name} must point into dist/`);
        }
      }
      for (const name of Object.keys(bins)) {
        if (!config.bins.allowed.includes(name)) {
          failures.push(`${label}: unexpected bin entry "${name}"`);
        }
      }
    }
  }

  for (const field of Object.keys(config.allowlist)) {
    const allowed = config.allowlist[field];
    const declared = manifest[field] ?? {};
    for (const name of Object.keys(declared)) {
      if (!allowed.has(name)) {
        failures.push(`${label}: ${field}.${name} is not on the dependency allowlist`);
      }
    }
  }

  if (config.requireFacadeDependency) {
    const facadeSpec = manifest.dependencies?.["vibe-acp-client"];
    if (typeof facadeSpec !== "string" || facadeSpec.length === 0) {
      failures.push(`${label}: dependencies.vibe-acp-client is required`);
    } else if (!/^\^\d+\.\d+\.\d+$/.test(facadeSpec)) {
      failures.push(
        `${label}: published provider must use a caret semver range for dependencies.vibe-acp-client (found "${facadeSpec}")`,
      );
    }
  }

  const manifestDir = dirname(join(root, config.path));
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  for (const requiredFile of ["LICENSE", "NOTICE"]) {
    if (!existsSync(join(manifestDir, requiredFile))) {
      failures.push(`${label}: required packaged file ${requiredFile} is missing`);
    }
    if (!files.includes(requiredFile)) {
      failures.push(`${label}: "files" must include ${requiredFile}`);
    }
  }

  if (!existsSync(join(root, config.lockfile))) {
    failures.push(`${config.lockfile} is missing; exact pins must be committed`);
  }

  return failures;
}

function rootFromArgv(argv) {
  const index = argv.indexOf("--root");
  if (index === -1) return PROJECT_ROOT;
  const value = argv[index + 1];
  if (value === undefined || value.length === 0 || value.startsWith("--")) {
    throw new Error("--root requires a directory path");
  }
  return resolve(value);
}

function main(root = PROJECT_ROOT) {
  const { files, hits, scannedBytes } = scanSources(root);
  const manifestFailures = [];
  for (const config of MANIFESTS) {
    manifestFailures.push(...checkManifest(readManifest(root, config), config, root));
  }

  if (hits.length > 0) {
    for (const hit of hits) {
      process.stderr.write(
        `${hit.file}:${hit.line}: [${hit.id}] ${hit.message}\n  > ${hit.text}\n`,
      );
    }
  }
  for (const failure of manifestFailures) {
    process.stderr.write(`[manifest] ${failure}\n`);
  }

  const failures = hits.length + manifestFailures.length;
  if (failures > 0) {
    process.stderr.write(
      `mandate audit FAILED: ${failures} violation(s) in ${files.length} file(s)\n`,
    );
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `mandate audit clean: ${files.length} file(s), ${scannedBytes} bytes scanned; ` +
      "dependency allowlists, ESM, engines.node, bin and package-lock.json verified\n",
  );
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  try {
    main(rootFromArgv(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(
      `mandate audit internal error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  }
}
