import { render, screen, fireEvent } from "@testing-library/react";
import * as React from "react";
import { FormProvider, useForm } from "react-hook-form";
import type { UseFormReturn } from "react-hook-form";
import { vi } from "vitest";

import { FormBuilderField } from "./FormBuilderField";

vi.mock("@formkit/auto-animate/react", () => ({
  useAutoAnimate: () => [null],
}));

const renderComponent = ({
  props: props,
  formDefaultValues,
}: {
  props: Parameters<typeof FormBuilderField>[0];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  formDefaultValues?: any;
}) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let formMethods: UseFormReturn<any> | undefined;
  const Wrapper = ({ children }: { children: React.ReactNode }) => {
    const form = useForm({
      defaultValues: formDefaultValues,
    });
    formMethods = form;
    return <FormProvider {...form}>{children}</FormProvider>;
  };
  render(<FormBuilderField {...props} />, { wrapper: Wrapper });
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  return { formMethods: formMethods! };
};

describe("FormBuilderField", () => {
  it("verify a text type input field", () => {
    const { formMethods } = renderComponent({
      props: {
        field: {
          name: "textInput1",
          type: "text",
          label: "Text Input 1",
          placeholder: "Enter text",
        },
        readOnly: false,
        className: "",
      },
      formDefaultValues: {},
    });
    expect(component.getFieldInput({ label: "Text Input 1" }).value).toEqual("");
    component.fillFieldInput({ label: "Text Input 1", value: "test" });
    expectScenario.toHaveFieldValue({
      label: "Text Input 1",
      identifier: "textInput1",
      value: "test",
      formMethods,
    });
  });
});

const component = {
  getFieldInput: ({ label }: { label: string }) =>
    screen.getByRole("textbox", { name: label }) as HTMLInputElement,
  fillFieldInput: ({ label, value }: { label: string; value: string }) => {
    fireEvent.change(component.getFieldInput({ label }), { target: { value } });
  },
};

const expectScenario = {
  toHaveFieldValue: ({
    identifier,
    label,
    value,
    formMethods,
  }: {
    identifier: string;
    label: string;
    value: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    formMethods: UseFormReturn<any>;
  }) => {
    expect(component.getFieldInput({ label }).value).toEqual(value);
    expect(formMethods.getValues(`responses.${identifier}`)).toEqual(value);
  },
};

describe("FormBuilderField HTML security", () => {
  function renderBooleanLabel(label: string, labelAsSafeHtml: string) {
    return renderComponent({
      props: {
        field: {
          name: "acceptTerms",
          type: "boolean",
          label,
          labelAsSafeHtml,
        },
        readOnly: false,
        className: "",
      },
      formDefaultValues: {
        responses: {
          acceptTerms: false,
        },
      },
    });
  }

  it("does not fall back to raw HTML when the sanitized label is empty", () => {
    renderBooleanLabel(
      '<span onclick="void(0)">Untrusted fallback</span>',
      ""
    );

    expect(screen.getByRole("checkbox")).toBeInTheDocument();
    expect(screen.queryByText("Untrusted fallback")).toBeNull();
    expect(document.querySelector("[onclick]")).toBeNull();
  });

  it("preserves legitimate sanitized rich-text labels", () => {
    renderBooleanLabel(
      "Accept terms",
      "<strong>Accept terms</strong>"
    );

    const label = screen.getByText("Accept terms");

    expect(label.tagName).toBe("STRONG");
    expect(screen.getByRole("checkbox")).toBeInTheDocument();
  });

  it("sanitizes unsafe content at the checkbox rendering boundary", () => {
    renderBooleanLabel(
      "Accept terms",
      '<span onclick="void(0)">Accept terms</span>'
    );

    expect(screen.getByText("Accept terms")).toBeInTheDocument();
    expect(document.querySelector("[onclick]")).toBeNull();
  });

  it("preserves safe terms and conditions links", () => {
    renderBooleanLabel(
      "Terms and conditions",
      '<a href="https://example.invalid/terms">Terms and conditions</a>'
    );

    const link = screen.getByRole("link", {
      name: "Terms and conditions",
    });

    expect(link).toHaveAttribute(
      "href",
      "https://example.invalid/terms"
    );
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("rejects unsafe hyperlinks in checkbox labels", () => {
    renderBooleanLabel(
      "Terms",
      '<a href="javascript:void(0)">Terms</a>'
    );

    expect(screen.getByText("Terms")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Terms" })).toBeNull();
  });
});
