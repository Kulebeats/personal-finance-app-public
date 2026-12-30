/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useTransactionSelection } from "../useTransactionSelection";

it("starts selecting without a keyboard, and Done drops what was selected", () => {
  const { result } = renderHook(() => useTransactionSelection([]));
  expect(result.current.isSelecting).toBe(false);
  act(() => result.current.toggleSelecting());
  expect(result.current).toMatchObject({ isSelecting: true, selectedCount: 0 });
  act(() => result.current.toggleSelection("a"));
  act(() => result.current.toggleSelection("a"));
  expect(result.current.isSelecting).toBe(true);
  act(() => result.current.toggleSelection("a"));
  act(() => result.current.toggleSelecting());
  expect(result.current).toMatchObject({ isSelecting: false, selectedCount: 0 });
});

it("stops selecting once an action clears the selection it was given", () => {
  const { result } = renderHook(() => useTransactionSelection([]));
  act(() => result.current.toggleSelecting());
  act(() => result.current.toggleSelection("a"));
  act(() => result.current.clearSelectionIfCurrent(result.current.selectedIds));
  expect(result.current).toMatchObject({ isSelecting: false, selectedCount: 0 });
});
