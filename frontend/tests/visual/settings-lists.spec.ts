import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_CWD } from "./fixtures/data.mjs";

test("Skills and MCP settings fit long Chinese names and preserve keyboard focus during reordering", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("pi-science.locale", JSON.stringify("zh-Hans")));
  const name = "文献检索与数据分析".repeat(10);
  const connector = {
    connector_id: "papers", name: "papers", display_name: name, description: "检索科研文献。",
    source: "imported", transport: "streamable_http", endpoint_url: "https://example.org/mcp",
    args: [], runtime_config: { lifecycle: "lazy", auth: "auto", terms_url: "https://example.org/terms" },
    revision: 1, config_state: "valid", auth_state: "not-required", runtime_state: "unknown", tool_count: 0, error: null,
    settings: { enabled: true, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1 },
  };
  const disabled = {
    ...connector, connector_id: "code", name: "code", display_name: "代码分析",
    settings: { ...connector.settings, enabled: false },
  };
  await page.route("**/api/mcp/connectors", (route) => route.fulfill({ json: { connectors: [disabled, connector] } }));
  await page.route("**/api/mcp/connectors/papers/settings", (route) => {
    connector.settings.enabled = route.request().postDataJSON().enabled;
    return route.fulfill({ json: connector });
  });
  await page.route("**/api/mcp/connectors/papers/tools*", (route) => route.fulfill({ json: { tools: [], cached_at: null } }));
  await page.route("**/api/mcp/connectors/papers/credential", (route) => route.fulfill({
    json: { capability: "unsupported", configured: false, credential_ref: null },
  }));

  await page.goto(workspaceRoute(VISUAL_CWD, "/settings?section=mcp"));
  const panel = page.getByRole("tabpanel");
  const group = panel.getByRole("region", { name: "用户 MCP 服务器" });
  const toggle = group.getByRole("switch", { name: `启用 ${name}`, exact: true });
  await expect(toggle).toBeChecked();
  await expect(group.getByRole("switch").first()).toHaveAccessibleName(`启用 ${name}`);
  const disclosure = group.getByRole("button", { name: new RegExp(`^(展开|收起) ${name} 的详情$`) });
  await disclosure.press("Enter");
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(group.getByText("检索科研文献。")).toBeVisible();
  await expect(group.getByRole("paragraph").filter({ hasText: "按需启动" })).toBeVisible();
  await expect(group.getByText("https://example.org/mcp")).toBeHidden();
  await group.getByText("高级设置", { exact: true }).press("Enter");
  await expect(group.getByText("https://example.org/mcp")).toBeVisible();

  await toggle.press("Space");
  await expect(toggle).not.toBeChecked();
  await expect(group.getByRole("switch").last()).toHaveAccessibleName(`启用 ${name}`);
  await expect(toggle).toBeFocused();
  await expect(group.getByText("https://example.org/mcp")).toBeVisible();
  await expect.poll(() => panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);

  const skillName = "long-research-skill-".repeat(6);
  await page.route("**/api/settings/skills?*", (route) => route.fulfill({
    json: { skills: [{ skill_id: "skill", name: skillName, description: "科研技能说明。", source: "project" }] },
  }));
  await page.goto(workspaceRoute(VISUAL_CWD, "/settings?section=skills"));
  const skills = page.getByRole("tabpanel").getByRole("region", { name: "项目技能" });
  await expect(skills.getByRole("switch", { name: `启用 ${skillName}` })).toBeChecked();
  await skills.getByRole("button", { name: `展开 ${skillName} 的详情` }).press("Enter");
  await expect(skills.getByText("科研技能说明。")).toBeVisible();
  await expect.poll(() => page.getByRole("tabpanel").evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
});
