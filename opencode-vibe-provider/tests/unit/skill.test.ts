import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  HOST_TOOLS_SKILL_ID,
  readBundledHostToolsSkill,
} from "../../src/skill.js";

describe("bundled vibe-agent-host-tools skill", () => {
  it("loads the packaged SKILL.md with host-tool and subagent guidance", () => {
    const skill = readBundledHostToolsSkill();
    expect(skill.id).toBe(HOST_TOOLS_SKILL_ID);
    expect(skill.name).toBe(HOST_TOOLS_SKILL_ID);
    expect(existsSync(skill.path)).toBe(true);
    expect(skill.path).toMatch(/skills[\\/]vibe-agent-host-tools[\\/]SKILL\.md$/);
    expect(skill.description).toContain("mcp_opencode_host");
    expect(skill.content).toContain("mcp_opencode_host.todowrite");
    expect(skill.content).toContain("mcp_opencode_host.skill");
    expect(skill.content).toContain("mcp_opencode_host.question");
    expect(skill.content).toContain("mcp_opencode_host.subagent");
    expect(skill.content).toContain("provider/model");
    expect(skill.content).toContain("provider/model#variant");
    expect(skill.content.toLowerCase()).toContain("do not poll or wait");
    expect(skill.description).toContain("not configured");
    expect(skill.content).toContain("not configured");
  });
});
