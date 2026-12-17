// @vitest-environment jsdom
import { useEffect, useState } from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AstryxTestWrapper } from "@/test-utils/AstryxTestWrapper";
import { i18nReady } from "@/i18n";
import { CoordinateHub } from "./hub";
import { LinkControls } from "./LinkControls";

await i18nReady;

afterEach(cleanup);

function Harness({ hub }: { hub: CoordinateHub }) {
  const [state, setState] = useState(hub.linkState());
  useEffect(() => hub.subscribeLinkState(() => setState(hub.linkState())), [hub]);
  return <LinkControls hub={hub} state={state} />;
}

describe("LinkControls", () => {
  it("switches from multi-chain to single-chain and changes the active chain", async () => {
    const hub = new CoordinateHub(() => {});
    hub.describeStructure("mol", { mappedChains: ["A", "B"], homomer: true });
    render(
      <AstryxTestWrapper>
        <Harness hub={hub} />
      </AstryxTestWrapper>,
    );
    const multi = screen.getByRole("button", { name: "Multi-chain" });
    expect(multi.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Single chain" }));
    expect(hub.linkState().mode).toBe("single");
    expect(screen.getByRole("button", { name: "Active chain: Chain A" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Active chain: Chain A" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Chain B/ }));
    expect(hub.linkState().activeChain).toBe("B");
    expect(screen.getByRole("button", { name: "Active chain: Chain B" })).toBeTruthy();
  });

  it("disables multi-chain with a reason for heteromers", () => {
    const hub = new CoordinateHub(() => {});
    hub.describeStructure("mol", {
      mappedChains: ["A", "B"],
      homomer: false,
      reason: "notHomomer",
    });
    render(
      <AstryxTestWrapper>
        <Harness hub={hub} />
      </AstryxTestWrapper>,
    );
    const multi = screen.getByRole("button", { name: "Multi-chain" });
    expect(multi.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Mapped chains have different sequences")).toBeTruthy();
    fireEvent.click(multi);
    expect(hub.linkState().mode).toBe("single");
  });

  it("disables multi-chain when only one chain has a mapping", () => {
    const hub = new CoordinateHub(() => {});
    hub.describeStructure("mol", {
      mappedChains: ["A"],
      homomer: false,
      reason: "multiNeedsCopies",
    });
    render(
      <AstryxTestWrapper>
        <Harness hub={hub} />
      </AstryxTestWrapper>,
    );
    expect(screen.getByText("Needs at least 2 mapped chains")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Multi-chain" }).getAttribute("aria-disabled"),
    ).toBe("true");
  });
});
