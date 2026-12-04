import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useUiStore } from "../../lib/ui";
import { AstryxLocaleBridge } from "./AstryxAppProviders";

describe("AstryxLocaleBridge", () => {
  beforeEach(() => {
    useUiStore.setState({ locale: "zh-Hans" });
  });

  afterEach(() => {
    cleanup();
    useUiStore.setState({ locale: "en" });
  });

  it("renders children with the bundled zh-CN catalog on the first pass", () => {
    render(
      <AstryxLocaleBridge>
        <div>child</div>
      </AstryxLocaleBridge>,
    );
    expect(screen.getByText("child")).toBeInTheDocument();
  });
});
