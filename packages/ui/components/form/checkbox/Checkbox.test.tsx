import { render, fireEvent } from "@testing-library/react";
import React from "react";
import { vi } from "vitest";

import { CheckboxField } from "./Checkbox";

const basicProps = { label: "Test Label", description: "Test Description" };

describe("Tests for CheckboxField component", () => {
  test("Should render the label and the description correctly", () => {
    const { getByText } = render(<CheckboxField {...basicProps} />);

    const labelElement = getByText("Test Label");
    expect(labelElement).toBeInTheDocument();

    const descriptionElement = getByText("Test Description");
    expect(descriptionElement).toBeInTheDocument();
  });

  test("Should render the description correctly when the prop descriptionAsLabel is true", () => {
    const { getByText } = render(<CheckboxField {...basicProps} descriptionAsLabel />);

    const descriptionElement = getByText("Test Label");
    expect(descriptionElement).toBeInTheDocument();
  });

  test("Should trigger onChange event correctly", () => {
    const handleChange = vi.fn();
    const { getByRole } = render(<CheckboxField {...basicProps} onChange={handleChange} />);

    const checkboxInput = getByRole("checkbox");

    fireEvent.click(checkboxInput);

    expect(handleChange).toHaveBeenCalled();
  });
  test("Should disable the checkbox when disabled prop is true", () => {
    const { getByRole } = render(<CheckboxField {...basicProps} disabled />);

    const checkboxInput = getByRole("checkbox");
    expect(checkboxInput).toBeDisabled();
  });

  test("Should change the checked state when clicked", () => {
    const { getByRole } = render(<CheckboxField {...basicProps} disabled />);
    const checkboxInput = getByRole("checkbox");

    expect(checkboxInput).not.toBeChecked();
    expect(checkboxInput).toBeTruthy();

    fireEvent.click(checkboxInput);

    expect(checkboxInput).toBeChecked();
    expect(checkboxInput).toBeTruthy();

    fireEvent.click(checkboxInput);

    expect(checkboxInput).not.toBeChecked();
  });
});

describe("CheckboxField HTML security", () => {
  test("preserves legitimate rich-text descriptions", () => {
    const { container } = render(
      <CheckboxField
        descriptionAsSafeHtml="<strong>Accept the terms</strong>"
      />
    );

    expect(container.querySelector("strong")?.textContent).toBe(
      "Accept the terms"
    );
  });

  test("removes script elements", () => {
    const { container, getByText } = render(
      <CheckboxField
        descriptionAsSafeHtml="<script>void(0)</script><p>Accept terms</p>"
      />
    );

    expect(container.querySelector("script")).toBeNull();
    expect(getByText("Accept terms")).toBeInTheDocument();
  });

  test("removes inline event handlers", () => {
    const { container } = render(
      <CheckboxField
        descriptionAsSafeHtml={'<span onclick="void(0)">Accept terms</span>'}
      />
    );

    expect(container.querySelector("[onclick]")).toBeNull();
  });

  test("rejects unsafe hyperlink protocols", () => {
    const { container } = render(
      <CheckboxField
        descriptionAsSafeHtml={'<a href="javascript:void(0)">Terms</a>'}
      />
    );

    expect(container.querySelector("a[href]")).toBeNull();
  });

  test("preserves legitimate links with security attributes", () => {
    const { getByRole } = render(
      <CheckboxField
        descriptionAsSafeHtml={'<a href="https://example.invalid/terms">Terms</a>'}
      />
    );

    const link = getByRole("link", { name: "Terms" });

    expect(link).toHaveAttribute(
      "href",
      "https://example.invalid/terms"
    );
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  test("removes unapproved inline CSS", () => {
    const { container } = render(
      <CheckboxField
        descriptionAsSafeHtml={'<p style="position:fixed">Terms</p>'}
      />
    );

    expect(container.querySelector("[style]")).toBeNull();
  });

  test("keeps ordinary descriptions as escaped text", () => {
    const description = "<strong>Plain text</strong>";

    const { container, getByText } = render(
      <CheckboxField description={description} />
    );

    expect(container.querySelector("strong")).toBeNull();
    expect(getByText(description)).toBeInTheDocument();
  });
});
