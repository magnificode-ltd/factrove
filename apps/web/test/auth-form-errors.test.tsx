/**
 * @vitest-environment happy-dom
 */
import { act, type ReactNode } from "react";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const query = vi.hoisted(() => ({ value: "" }));
const signUpEmail = vi.fn();
const signInEmail = vi.fn();
const requestPasswordReset = vi.fn();
const resetPassword = vi.fn();

vi.mock("@/auth/sign-in-options", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/auth/sign-in-options")>()),
  fetchSignInOptions: () => Promise.resolve({ google: false, password: true, automaticJoin: false, organizationCreation: true }),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(query.value),
}));

vi.mock("@/auth/client", () => ({
  authClient: {
    signUp: {
      email: (...args: unknown[]) => signUpEmail(...args),
    },
    signIn: {
      email: (...args: unknown[]) => signInEmail(...args),
    },
    requestPasswordReset: (...args: unknown[]) => requestPasswordReset(...args),
    resetPassword: (...args: unknown[]) => resetPassword(...args),
  },
}));

import { parseAuthError } from "../src/auth/form-errors";
import SignupPage from "../src/app/(browse)/signup/page";
import LoginPage from "../src/app/(browse)/login/page";
import { ForgotPasswordForm } from "../src/components/forgot-password-form";
import { ResetPasswordForm } from "../src/components/reset-password-form";

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  document.cookie = "factrove-invite-next=; Path=/; Max-Age=0";
  query.value = "";
  signUpEmail.mockReset();
  signInEmail.mockReset();
  requestPasswordReset.mockReset();
  resetPassword.mockReset();
});

describe("parseAuthError", () => {
  it("strips raw prefixes and maps field validation errors", () => {
    expect(parseAuthError({
      status: 400,
      code: "VALIDATION_ERROR",
      message: "[body.email] Invalid email address",
    })).toEqual({
      fields: { email: "Invalid email address" },
      form: null,
    });
  });

  it("maps multiple prefixed issues to their fields and strips every prefix", () => {
    expect(parseAuthError({
      message: "[body.name] Expected string; [body.password] Password too short",
    })).toEqual({
      fields: {
        name: "Expected string",
        password: "Password too short",
      },
      form: null,
    });
  });

  it("maps field error codes without prefixes", () => {
    expect(parseAuthError({ code: "INVALID_EMAIL", message: "Invalid email" })).toEqual({
      fields: { email: "Invalid email" },
      form: null,
    });
    expect(parseAuthError({ code: "PASSWORD_TOO_SHORT", message: "Password too short" })).toEqual({
      fields: { password: "Password too short" },
      form: null,
    });
    expect(parseAuthError({
      code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
      message: "User already exists. Use another email.",
    })).toEqual({
      fields: { email: "User already exists. Use another email." },
      form: null,
    });
  });

  it("keeps invalid credentials as a form-level error", () => {
    expect(parseAuthError({
      status: 401,
      code: "INVALID_EMAIL_OR_PASSWORD",
      message: "Invalid email or password",
    })).toEqual({
      fields: {},
      form: "Invalid email or password",
    });
  });

  it("maps aliases and moves unknown fields to a cleaned form-level message", () => {
    expect(parseAuthError(
      { message: "[body.newPassword] Password too long" },
      { aliases: { newPassword: "password" }, fields: ["password"] },
    )).toEqual({
      fields: { password: "Password too long" },
      form: null,
    });
    expect(parseAuthError(
      { message: "[body.token] Invalid token" },
      { fields: ["password"] },
    )).toEqual({
      fields: {},
      form: "Invalid token",
    });
  });

  it("cleans query prefixes and bracketed body messages without a field", () => {
    expect(parseAuthError({ message: "[query.email] Invalid email address" })).toEqual({
      fields: { email: "Invalid email address" },
      form: null,
    });
    expect(parseAuthError({ message: "[body] The request is invalid." })).toEqual({
      fields: {},
      form: "The request is invalid.",
    });
  });
});

describe("sign-up field errors", () => {
  it("shows inline errors for invalid email, blank name, and short password without calling the API", async () => {
    const container = await render(<SignupPage />);

    await submitSignup(container, "tom");
    expect(signUpEmail).not.toHaveBeenCalled();
    const email = input(container, "email");
    expect(email.getAttribute("aria-invalid")).toBe("true");
    expect(email.getAttribute("aria-describedby")).toBe("email-error");
    expect(container.querySelector("#email-error")?.textContent).toBe("Enter a valid email address.");
    expect(input(container, "name").getAttribute("aria-invalid")).toBeNull();
    expect(input(container, "password").getAttribute("aria-invalid")).toBeNull();

    await type(input(container, "name"), "   ");
    await type(input(container, "email"), "ada@example.com");
    await type(input(container, "password"), "password-123");
    await submit(container);
    expect(signUpEmail).not.toHaveBeenCalled();
    const name = input(container, "name");
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(name.getAttribute("aria-describedby")).toBe("name-error");
    expect(container.querySelector("#name-error")?.textContent).toBe("Enter a name.");
    expect(input(container, "email").getAttribute("aria-invalid")).toBeNull();

    await type(input(container, "name"), "Ada");
    await type(input(container, "password"), "short");
    await submit(container);
    expect(signUpEmail).not.toHaveBeenCalled();
    const password = input(container, "password");
    expect(password.getAttribute("aria-invalid")).toBe("true");
    expect(password.getAttribute("aria-describedby")).toBe("password-error");
    expect(container.querySelector("#password-error")?.textContent).toBe("Use at least 8 characters.");
    expect(input(container, "name").getAttribute("aria-invalid")).toBeNull();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });

  it("renders an invalid email response inline on the email input", async () => {
    signUpEmail.mockResolvedValue({
      error: { status: 400, code: "VALIDATION_ERROR", message: "[body.email] Invalid email address" },
    });
    const container = await render(<SignupPage />);
    await submitSignup(container, "tom+1@magnifico");

    const email = input(container, "email");
    expect(email.getAttribute("aria-invalid")).toBe("true");
    expect(email.getAttribute("aria-describedby")).toBe("email-error");
    expect(container.querySelector("#email-error")?.textContent).toBe("Invalid email address");
    expect(input(container, "name").getAttribute("aria-invalid")).toBeNull();
    expect(input(container, "password").getAttribute("aria-invalid")).toBeNull();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("[body.");
  });

  it("renders name and password validation errors on their inputs", async () => {
    signUpEmail.mockResolvedValue({
      error: {
        status: 400,
        code: "VALIDATION_ERROR",
        message: "[body.name] Expected string; [body.password] Password too short",
      },
    });
    const container = await render(<SignupPage />);
    await submitSignup(container, "tom+1@magnifico.com");

    const name = input(container, "name");
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(name.getAttribute("aria-describedby")).toBe("name-error");
    expect(container.querySelector("#name-error")?.textContent).toBe("Expected string");
    const password = input(container, "password");
    expect(password.getAttribute("aria-invalid")).toBe("true");
    expect(password.getAttribute("aria-describedby")).toBe("password-error");
    expect(container.querySelector("#password-error")?.textContent).toBe("Password too short");
    expect(input(container, "email").getAttribute("aria-invalid")).toBeNull();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(2);
    expect(container.textContent).not.toContain("[body.");
  });
});

describe("sign-in field errors", () => {
  it("shows inline errors for invalid email and empty password without calling the API", async () => {
    const container = await render(<LoginPage />);

    await submitLogin(container, "tom");
    expect(signInEmail).not.toHaveBeenCalled();
    const email = input(container, "email");
    expect(email.getAttribute("aria-invalid")).toBe("true");
    expect(email.getAttribute("aria-describedby")).toBe("email-error");
    expect(container.querySelector("#email-error")?.textContent).toBe("Enter a valid email address.");
    expect(input(container, "password").getAttribute("aria-invalid")).toBeNull();

    await type(input(container, "email"), "ada@example.com");
    await type(input(container, "password"), "");
    await submit(container);
    expect(signInEmail).not.toHaveBeenCalled();
    const password = input(container, "password");
    expect(password.getAttribute("aria-invalid")).toBe("true");
    expect(password.getAttribute("aria-describedby")).toBe("password-error");
    expect(container.querySelector("#password-error")?.textContent).toBe("Enter a password.");
    expect(input(container, "email").getAttribute("aria-invalid")).toBeNull();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });

  it("renders a prefixed email validation error inline", async () => {
    signInEmail.mockResolvedValue({
      error: { status: 400, code: "VALIDATION_ERROR", message: "[body.email] Invalid email address" },
    });
    const container = await render(<LoginPage />);
    await submitLogin(container, "tom+1@magnifico");

    const email = input(container, "email");
    expect(email.getAttribute("aria-invalid")).toBe("true");
    expect(email.getAttribute("aria-describedby")).toBe("email-error");
    expect(container.querySelector("#email-error")?.textContent).toBe("Invalid email address");
    expect(input(container, "password").getAttribute("aria-invalid")).toBeNull();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("[body.");
  });

  it("keeps invalid credentials in a form-level banner", async () => {
    signInEmail.mockResolvedValue({
      error: { status: 401, code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" },
    });
    const container = await render(<LoginPage />);
    await submitLogin(container, "ada@example.com");

    expect(input(container, "email").getAttribute("aria-invalid")).toBeNull();
    expect(input(container, "password").getAttribute("aria-invalid")).toBeNull();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Invalid email or password");
    expect(container.textContent).not.toContain("[body.");
  });
});

describe("forgot-password field errors", () => {
  it("renders a client-side email error inline without calling the API", async () => {
    const container = await render(<ForgotPasswordForm next="/" />);
    await submitEmail(container, "tom");

    expect(requestPasswordReset).not.toHaveBeenCalled();
    const email = input(container, "email");
    expect(email.getAttribute("aria-invalid")).toBe("true");
    expect(email.getAttribute("aria-describedby")).toBe("email-error");
    expect(container.querySelector("#email-error")?.textContent).toBe("Enter a valid email address.");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("[body.");
  });

  it("renders an API email validation error inline", async () => {
    requestPasswordReset.mockResolvedValue({
      error: { status: 400, code: "VALIDATION_ERROR", message: "[body.email] Invalid email address" },
    });
    const container = await render(<ForgotPasswordForm next="/" />);
    await submitEmail(container, "tom+1@magnifico");

    expect(requestPasswordReset).toHaveBeenCalledWith({ email: "tom+1@magnifico" });
    const email = input(container, "email");
    expect(email.getAttribute("aria-invalid")).toBe("true");
    expect(email.getAttribute("aria-describedby")).toBe("email-error");
    expect(container.querySelector("#email-error")?.textContent).toBe("Invalid email address");
    expect(container.querySelector('[data-testid="forgot-password-sent"]')).toBeNull();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("[body.");
  });
});

describe("reset-password field errors", () => {
  it("renders password rule and confirmation errors on their inputs", async () => {
    const container = await render(<ResetPasswordForm token="reset-token" next="/" />);
    await submitPasswords(container, "password123", "password123");

    expect(resetPassword).not.toHaveBeenCalled();
    const password = input(container, "password");
    expect(password.getAttribute("aria-invalid")).toBe("true");
    expect(password.getAttribute("aria-describedby")).toBe("password-hint password-error");
    expect(container.querySelector("#password-error")?.textContent).toBe("Choose a less common password.");
    expect(input(container, "confirm").getAttribute("aria-invalid")).toBeNull();

    await submitPasswords(container, "canyon-lantern-48", "canyon-lantern-49");
    expect(resetPassword).not.toHaveBeenCalled();
    expect(input(container, "password").getAttribute("aria-invalid")).toBeNull();
    const confirm = input(container, "confirm");
    expect(confirm.getAttribute("aria-invalid")).toBe("true");
    expect(confirm.getAttribute("aria-describedby")).toBe("confirm-error");
    expect(container.querySelector("#confirm-error")?.textContent).toBe("Enter the same password again.");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("[body.");
  });

  it("maps a prefixed API password error onto the password input", async () => {
    resetPassword.mockResolvedValue({
      error: { status: 400, code: "VALIDATION_ERROR", message: "[body.newPassword] Password too short" },
    });
    const container = await render(<ResetPasswordForm token="reset-token" next="/" />);
    await submitPasswords(container, "canyon-lantern-48", "canyon-lantern-48");

    expect(resetPassword).toHaveBeenCalledWith({ newPassword: "canyon-lantern-48", token: "reset-token" });
    const password = input(container, "password");
    expect(password.getAttribute("aria-invalid")).toBe("true");
    expect(password.getAttribute("aria-describedby")).toBe("password-hint password-error");
    expect(container.querySelector("#password-error")?.textContent).toBe("Password too short");
    expect(input(container, "confirm").getAttribute("aria-invalid")).toBeNull();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("[body.");
  });
});

async function render(node: ReactNode): Promise<HTMLElement> {
  act(() => {
    root?.unmount();
  });
  document.body.innerHTML = "";
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
  });
  await flush();
  return container;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function submitSignup(container: HTMLElement, email: string) {
  await type(input(container, "name"), "Tom");
  await type(input(container, "email"), email);
  await type(input(container, "password"), "password-123");
  await submit(container);
}

async function submitLogin(container: HTMLElement, email: string) {
  await type(input(container, "email"), email);
  await type(input(container, "password"), "password-123");
  await submit(container);
}

async function submitEmail(container: HTMLElement, email: string) {
  await type(input(container, "email"), email);
  await submit(container);
}

async function submitPasswords(container: HTMLElement, password: string, confirm: string) {
  await type(input(container, "password"), password);
  await type(input(container, "confirm"), confirm);
  await submit(container);
}

async function submit(container: HTMLElement) {
  const button = container.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!button) throw new Error("submit button missing");
  await act(async () => {
    button.click();
  });
  await flush();
}

async function type(element: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function input(container: HTMLElement, name: string): HTMLInputElement {
  const element = container.querySelector<HTMLInputElement>(`input[name="${name}"]`);
  if (!element) throw new Error(`${name} field missing`);
  return element;
}
