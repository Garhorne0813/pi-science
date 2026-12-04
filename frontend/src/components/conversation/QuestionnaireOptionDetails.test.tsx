import { beforeAll, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QuestionnaireOptionDetails } from "./QuestionnaireOptionDetails";
import i18n from "../../i18n";

const option = { label: "Fast", description: "Shortest turnaround." };

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

describe("QuestionnaireOptionDetails", () => {
  it("opens a labelled dialog from a sibling trigger", async () => {
    render(<QuestionnaireOptionDetails option={option} active disabled={false} />);
    const trigger = screen.getByRole("button", { name: "Preview Fast" });
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Preview Fast" });
    expect(dialog).toHaveTextContent("Shortest turnaround.");
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Preview Fast" })).not.toBeInTheDocument());
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("renders nothing without description or preview", () => {
    const { container } = render(
      <QuestionnaireOptionDetails option={{ label: "Plain", description: "" }} active disabled={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
