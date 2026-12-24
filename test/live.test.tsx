// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AutoRefresh, Countdown, SubmitButton } from "../src/app/live";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => {
  const router = { refresh };
  return { useRouter: () => router };
});

let root: Root;
let page: HTMLElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
  refresh.mockClear();
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
});
afterEach(async () => {
  await act(async () => root.unmount());
  page.remove();
  vi.useRealTimers();
});

const pass = (seconds: number) => act(async () => vi.advanceTimersByTime(seconds * 1000));

test("the countdown ticks down and stops at zero", async () => {
  await act(async () => root.render(<Countdown until="2026-01-01T00:01:05Z" />));
  expect(page.textContent).toBe("01:05");
  await pass(6);
  expect(page.textContent).toBe("00:59");
  await pass(300);
  expect(page.textContent).toBe("00:00");
});

test("the page refreshes on a timer until it is closed", async () => {
  await act(async () => root.render(<AutoRefresh seconds={5} />));
  await pass(11);
  expect(refresh).toHaveBeenCalledTimes(2);
  await act(async () => root.render(null));
  await pass(20);
  expect(refresh).toHaveBeenCalledTimes(2);
});

test("the button is disabled while its form is being submitted", async () => {
  let finish = () => {};
  const action = () => new Promise<void>((resolve) => (finish = resolve));
  await act(async () =>
    root.render(
      <form action={action}>
        <SubmitButton>Release</SubmitButton>
      </form>,
    ),
  );
  const button = page.querySelector("button")!;
  await act(async () => button.click());
  expect(button.disabled).toBe(true);
  expect(button.textContent).toBe("Working…");
  await act(async () => finish());
  expect(button.disabled).toBe(false);
  expect(button.textContent).toBe("Release");
});
