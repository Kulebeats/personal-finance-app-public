/**
 * @vitest-environment jsdom
 *
 * NEW-37 / R18.3: the Import wizard is a named dialog, so a screen reader
 * announces what opened (it had no DialogTitle, so the dialog had no name).
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ImportWizard } from "../ImportWizard";

vi.mock("../ImportWizardContext", () => ({
  useImportWizard: () => ({ isOpen: true, closeWizard: vi.fn(), currentStep: "upload" }),
}));
vi.mock("../steps/UploadStep", () => ({ UploadStep: () => <h2>Upload your transactions file</h2> }));

describe("ImportWizard", () => {
  it("opens as a dialog named Import transactions", () => {
    render(<ImportWizard />);
    expect(screen.getByRole("dialog", { name: "Import transactions" })).toBeInTheDocument();
  });
});
