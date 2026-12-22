import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Supply-chain guard for .github/. Every third-party action is pinned to a full commit SHA with its version in a
 * trailing comment, every workflow declares top-level `permissions:`, and Dependabot watches `github-actions`. A tag
 * like `@v7` can be moved to new code with no diff here; a commit SHA cannot.
 *
 * It checks shape, not truth: it cannot tell that a SHA is the release its comment names. The text of block scalars
 * (`run: |`) is skipped, so a script that mentions `uses:` neither trips nor satisfies a check.
 */
const GITHUB_DIR = fileURLToPath(new URL("../../.github/", import.meta.url));

function structuralLines(yaml: string): string[] {
  const out: string[] = [];
  let block: number | null = null;
  for (const line of yaml.replace(/\r\n/g, "\n").split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (block !== null) {
      if (!line.trim() || indent > block) continue;
      block = null;
    }
    out.push(line);
    // Up to the key, not the dash: under `- name: >-` a sibling `uses:` is structure, not body.
    const m = line.match(/^(\s*(?:-\s+)?)[^\s#][^:#]*:\s*[|>][-+0-9]*\s*(?:#.*)?$/);
    if (m) block = m[1].length;
  }
  return out;
}

/**
 * Every line with a `uses:` key that is not written exactly one of these ways:
 *   uses: owner/action@<40-hex SHA> # v1.2.3
 *   uses: ./.github/actions/<name>  (or ./.github/workflows/<file>; both folders are scanned here)
 *   uses: docker://image@sha256:<digest>
 * Any other YAML spelling (flow mapping, anchor, quoted key) is refused rather than parsed, so nothing slips past.
 */
function pinProblems(yaml: string): string[] {
  return structuralLines(yaml)
    .filter((line) => !line.trimStart().startsWith("#") && /\buses["']?\s*:/.test(line.replace(/\s#.*$/, "")))
    .filter(
      (line) =>
        !/^\s*(?:-\s+)?uses:\s+[^\s@"'&*!{]+@[0-9a-f]{40}\s+#\s*v\d\S*\s*$/.test(line) &&
        !/^\s*(?:-\s+)?uses:\s+\.\/\.github\/(?:actions|workflows)\/[\w./-]+\s*(?:#.*)?$/.test(line) &&
        !/^\s*(?:-\s+)?uses:\s+docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}\s*(?:#.*)?$/.test(line),
    );
}

/** True when `permissions:` is a top-level key with a value. */
function topLevelPermissions(yaml: string): boolean {
  const lines = structuralLines(yaml).filter((l) => l.trim() && !l.trimStart().startsWith("#"));
  const at = lines.findIndex((l) => /^permissions:/.test(l));
  if (at < 0) return false;
  const value = lines[at].replace(/^permissions:/, "").replace(/#.*$/, "").trim();
  return value ? !["~", "null"].includes(value) : /^\s+\S/.test(lines[at + 1] ?? "");
}

/** True when dependabot.yml has a github-actions entry for the repository root with a schedule, in this one layout. */
function watchesActions(yaml: string): boolean {
  return /^( *)- package-ecosystem: ["']?github-actions["']?\n\1  directory: ["']?\/["']?\n\1  schedule:\n\1    interval: \w+$/m.test(
    yaml.replace(/\r\n/g, "\n"),
  );
}

const yamlFiles = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? yamlFiles(join(dir, e.name)) : /\.ya?ml$/.test(e.name) ? [join(dir, e.name)] : [],
      )
    : [];

const workflows = yamlFiles(join(GITHUB_DIR, "workflows"));
const actions = yamlFiles(join(GITHUB_DIR, "actions"));
const SHA = "a".repeat(40);

describe("the guard itself", () => {
  it.each([
    ["a tag", "      - uses: actions/checkout@v7"],
    ["a short SHA", "      - uses: actions/checkout@3d3c42e # v7.0.1"],
    ["a branch", "        uses: 'owner/action@main'"],
    ["a doubled ref", `      - uses: owner/action@${SHA}@${SHA} # v1`],
    ["a suffixed SHA", `      - uses: owner/action@v1+${SHA} # v1`],
    ["a pin with no version comment", `      - uses: owner/action@${SHA}`],
    ["a date in place of a version", `      - uses: owner/action@${SHA} # 2026-12-22`],
    ["a pinned flow-mapping step", `      - {uses: owner/action@${SHA}} # v1`],
    ["a flow-mapping job", "  deploy: {uses: owner/repo/.github/workflows/deploy.yml@main}"],
    ["a space before the colon", "      - uses : actions/checkout@v7"],
    ["an anchored ref", "      - uses: &checkout actions/checkout@v7"],
    ["a local action outside .github", "      - uses: ./actions/build"],
    ["a flow-mapping step", "      - {uses: actions/checkout@v7, with: {fetch-depth: 0}}"],
    ["a quoted key", '      - "uses": actions/checkout@v7'],
    ["a step whose name is a block scalar", "      - name: >-\n          Check out\n        uses: actions/checkout@v7"],
    ["a docker tag", "      - uses: docker://alpine:3.20"],
    ["a ref on a local action", "      - uses: ./.github/actions/x@v1"],
  ])("flags %s", (_, yaml) => expect(pinProblems(yaml)).toHaveLength(1));

  it("accepts full pins, local actions, digests and script text", () => {
    const yaml = [
      `      - uses: actions/checkout@${SHA} # v7.0.1`,
      "        # uses: actions/checkout@v7",
      "      - uses: ./.github/actions/local",
      `      - uses: docker://alpine@sha256:${"b".repeat(64)}`,
      "      - run: |",
      "          echo 'uses: actions/checkout@v7'",
      "          uses: actions/checkout@v7",
    ].join("\n");
    expect(pinProblems(yaml)).toEqual([]);
  });

  it("reads only a top-level permissions key with a value", () => {
    expect(topLevelPermissions("permissions:\n  contents: read\njobs:\n")).toBe(true);
    expect(topLevelPermissions("permissions: {}\njobs:\n")).toBe(true);
    expect(topLevelPermissions("permissions:\njobs:\n")).toBe(false);
    expect(topLevelPermissions("jobs:\n  a:\n    permissions:\n      contents: read\n")).toBe(false);
    expect(topLevelPermissions("# permissions: read-all\njobs:\n")).toBe(false);
    expect(topLevelPermissions("jobs:\n  a: {}\npermissions: read-all\n")).toBe(true);
  });

  it("needs a github-actions entry for the root, with its own schedule", () => {
    const entry = (name: string, schedule: boolean, directory = "/") =>
      `  - package-ecosystem: ${name}\n    directory: "${directory}"\n${schedule ? "    schedule:\n      interval: weekly\n" : ""}`;
    expect(watchesActions(`updates:\n${entry("github-actions", true)}`)).toBe(true);
    expect(watchesActions(`updates:\n${entry("github-actions", false)}${entry("npm", true)}`)).toBe(false);
    expect(watchesActions(`updates:\n${entry("npm", true)}`)).toBe(false);
    expect(watchesActions(`updates:\n${entry("github-actions", true, "/other")}`)).toBe(false);
    const npm = '  - directory: "/"\n    package-ecosystem: npm\n    schedule:\n      interval: weekly\n';
    expect(watchesActions(`updates:\n${entry("github-actions", false)}${npm}`)).toBe(false);
    expect(watchesActions(`updates:\n${entry("github-actions", true).replace(/^/gm, "#")}`)).toBe(false);
  });
});

describe(".github", () => {
  it("has workflows to check", () => expect(workflows.length).toBeGreaterThan(0));

  it.each([...workflows, ...actions])("pins every action: %s", (file) => {
    expect(pinProblems(readFileSync(file, "utf8"))).toEqual([]);
  });

  it.each(workflows)("declares top-level permissions: %s", (file) => {
    expect(topLevelPermissions(readFileSync(file, "utf8"))).toBe(true);
  });

  it("has Dependabot watching github-actions", () => {
    expect(watchesActions(readFileSync(join(GITHUB_DIR, "dependabot.yml"), "utf8"))).toBe(true);
  });
});
