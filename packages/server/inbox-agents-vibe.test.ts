import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentEnvironmentFor, inboxAgentReach, planInboxAgentRemoval, readVibeEntry, setInboxAgentReach, vibeHome } from "./inbox-agents";
import { noteTarget } from "./inbox-agent-notes";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function envWithFakeVibe() {
  const root = mkdtempSync(join(tmpdir(), "plannotator-vibe-agents-"));
  roots.push(root);
  const home = join(root, "home");
  const bin = join(root, "bin");
  const dataDir = join(root, "data");
  const logFile = join(root, "vibe.log");
  mkdirSync(join(home, ".vibe"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // Fake `vibe` CLI supporting `mcp add` / `mcp remove` by updating $VIBE_HOME/config.toml (or ~/.vibe/config.toml).
  const script = `#!/bin/sh
echo "$@" >> "${logFile}"
VHOME="\${VIBE_HOME:-${join(home, ".vibe")}}"
CFG="$VHOME/config.toml"
if [ "$1" = "mcp" ] && [ "$2" = "add" ]; then
  shift 2
  NAME="$1"; shift
  CMD=""
  ARGS=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --command) CMD="$2"; shift 2 ;;
      --arg) ARGS="$ARGS\\"$2\\", "; shift 2 ;;
      *) shift ;;
    esac
  done
  ARGS="\${ARGS%, }"
  mkdir -p "$VHOME"
  printf '\\n[[mcp_servers]]\\nname = "%s"\\ntransport = "stdio"\\ncommand = "%s"\\nargs = [%s]\\n' "$NAME" "$CMD" "$ARGS" >> "$CFG"
  exit 0
fi
if [ "$1" = "mcp" ] && [ "$2" = "remove" ]; then
  rm -f "$CFG"
  exit 0
fi
if [ "$1" = "--version" ]; then
  echo "vibe 3.2.0"
  exit 0
fi
exit 0
`;
  const vibePath = join(bin, "vibe");
  writeFileSync(vibePath, script, { mode: 0o755 });
  chmodSync(vibePath, 0o755);

  const env = createAgentEnvironmentFor({
    homeDir: home,
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    cwd: root,
  });
  return { root, home, bin, dataDir, logFile, env };
}

describe("Mistral Vibe in Settings -> Agents", () => {
  test("readVibeEntry recognizes both single-string command and command + args forms in config.toml", () => {
    const { home } = envWithFakeVibe();
    const cfg = join(home, ".vibe", "config.toml");

    writeFileSync(
      cfg,
      `[[mcp_servers]]\nname = "plannotator-inbox"\ntransport = "stdio"\ncommand = "plannotator inbox mcp"\n`,
    );
    expect(readVibeEntry(cfg, [["/opt/plannotator", "inbox", "mcp"]])).toMatchObject({ kind: "ours" });

    writeFileSync(
      cfg,
      `[[mcp_servers]]\nname = "plannotator-inbox"\ntransport = "stdio"\ncommand = "/opt/plannotator"\nargs = ["inbox", "mcp"]\n`,
    );
    expect(readVibeEntry(cfg, [["/opt/plannotator", "inbox", "mcp"]])).toMatchObject({ kind: "ours" });

    writeFileSync(
      cfg,
      `[[mcp_servers]]\nname = "plannotator-inbox"\ntransport = "stdio"\ncommand = "/usr/local/bin/other-server"\n`,
    );
    expect(readVibeEntry(cfg, [["/opt/plannotator", "inbox", "mcp"]])).toMatchObject({ kind: "other" });
  });

  test("connect and disconnect run vibe mcp add/remove and update reach state", async () => {
    const { env, dataDir, logFile } = envWithFakeVibe();
    const opts = { dataDir, environment: env, selfCommand: ["/opt/plannotator"] };

    expect(await inboxAgentReach("mistral-vibe", opts)).toMatchObject({ kind: "mcp", on: false, state: "not_connected", path: "~/.vibe/config.toml" });

    await setInboxAgentReach("mistral-vibe", true, opts);
    expect(await inboxAgentReach("mistral-vibe", opts)).toMatchObject({ kind: "mcp", on: true, state: "connected", path: "~/.vibe/config.toml" });
    expect(readFileSync(logFile, "utf8")).toContain("mcp add plannotator-inbox --transport stdio --command /opt/plannotator --arg inbox --arg mcp");

    await setInboxAgentReach("mistral-vibe", false, opts);
    expect(await inboxAgentReach("mistral-vibe", opts)).toMatchObject({ kind: "mcp", on: false, state: "off" });
    expect(readFileSync(logFile, "utf8")).toContain("mcp remove plannotator-inbox");
  });

  test("turning off a hand-added plannotator-inbox entry removes it when toggled in Settings, while uninstall still leaves it alone", async () => {
    const { home, env, dataDir, logFile } = envWithFakeVibe();
    const opts = { dataDir, environment: env, selfCommand: ["/opt/plannotator"] };
    writeFileSync(
      join(home, ".vibe", "config.toml"),
      `[[mcp_servers]]\nname = "plannotator-inbox"\ntransport = "stdio"\ncommand = "plannotator inbox mcp"\n`,
    );

    expect(await inboxAgentReach("mistral-vibe", opts)).toMatchObject({ kind: "mcp", on: true, state: "connected" });
    // Uninstall never removes an unrecorded hand-added entry.
    expect(planInboxAgentRemoval(dataDir, env, ["/opt/plannotator", "inbox", "mcp"]).items.filter((i) => i.agent === "mistral-vibe")).toHaveLength(0);

    // Explicitly toggling the switch off in Settings removes the entry instead of snapping back on.
    const err = await setInboxAgentReach("mistral-vibe", false, opts);
    expect(err).toBeNull();
    expect(await inboxAgentReach("mistral-vibe", opts)).toMatchObject({ kind: "mcp", on: false, state: "off" });
    expect(readFileSync(logFile, "utf8")).toContain("mcp remove plannotator-inbox");
  });

  test("vibeHome and noteTarget honour VIBE_HOME and default to ~/.vibe/AGENTS.md", () => {
    const { home, env } = envWithFakeVibe();
    expect(vibeHome(env)).toBe(join(home, ".vibe"));
    expect(noteTarget("mistral-vibe", env)).toEqual({ path: join(home, ".vibe", "AGENTS.md"), create: true, reason: null });

    const customHome = join(home, "custom-vibe");
    const customEnv = createAgentEnvironmentFor({ homeDir: home, env: { HOME: home, VIBE_HOME: customHome }, cwd: home });
    expect(vibeHome(customEnv)).toBe(customHome);
    expect(noteTarget("mistral-vibe", customEnv)).toEqual({ path: join(customHome, "AGENTS.md"), create: true, reason: null });
  });
});
