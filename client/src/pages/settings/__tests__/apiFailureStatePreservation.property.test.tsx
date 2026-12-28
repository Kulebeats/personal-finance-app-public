/**
 * **Feature: settings-refactoring, Property 4: API Failure State Preservation**
 * **Validates: Requirements 4.4**
 * 
 * Property: For any API call that fails, the system SHALL retain the previous form values
 * and not corrupt the UI state.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createTestQueryClient } from '@/test-utils/queryClient';
import { clearCsrfToken } from '@/lib/api';
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from '@/lib/operation-lifetime';
import fc from 'fast-check';
import { useProfileForm } from '../sections/ProfileSection/useProfileForm';
import { ownProfileFixture, storedProfileFixture } from '../sections/ProfileSection/__tests__/profile-fixture';
import React from 'react';

// Mock toast
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

// Simple alphanumeric string generator to avoid encoding issues
const safeStringArb = fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9]{0,19}$/);

describe('Property 4: API Failure State Preservation', () => {
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    clearCsrfToken();
    vi.clearAllMocks();
    activateOperationLifetime(createOperationLifetime({ subject: 'owner' }));
  });

  afterEach(() => {
    global.fetch = originalFetch;
    retireOperationLifetime();
  });

  // Helper to create test setup
  const createTestSetup = (initialData: Record<string, unknown>) => {
    const queryClient = createTestQueryClient({
      defaultOptions: {
        queries: { staleTime: Infinity },
      },
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        {children}
      </QueryClientProvider>
    );

    return { queryClient, wrapper };
  };

  // Helper to setup mock fetch
  const setupMockFetch = (initialData: Record<string, unknown>, failOnPut = (_attempt: number) => true) => {
    let attemptCount = 0;
    let profile = ownProfileFixture('owner', { firstName: 'Test', lastName: 'Person', ...initialData });
    global.fetch = vi.fn().mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/csrf-token') return Response.json({ csrfToken: 'test-csrf' });
      if (url === '/api/settings/profile') {
        if (options?.method === 'PUT') {
          if (failOnPut(++attemptCount)) {
            return Response.json({ success: false, error: { message: 'Server error' } }, { status: 500 });
          }
          profile = storedProfileFixture(profile, JSON.parse(String(options.body)));
        }
        return Response.json({ success: true, data: { profile } });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    return () => attemptCount;
  };

  it('retains form values when API update fails', async () => {
    // Generate test data upfront
    const testCases = fc.sample(safeStringArb, 10);
    
    for (const fullName of testCases) {
      const initialData = {
        fullName,
        timezone: 'Africa/Lusaka',
        incomeFrequency: 'monthly',
        birthdayHideYear: false,
      };

      const { queryClient, wrapper } = createTestSetup(initialData);
      setupMockFetch(initialData);

      const { result, unmount } = renderHook(() => useProfileForm(), { wrapper });

      await waitFor(() => expect(result.current.isLoading).toBe(false), { timeout: 2000 });

      const beforeSave = result.current.form.getValues().fullName;
      expect(beforeSave).toBe(fullName);

      await act(async () => {
        await expect(result.current.saveProfile(result.current.form.getValues())).rejects.toMatchObject({ status: 500 });
      });

      const afterFailure = result.current.form.getValues().fullName;
      expect(afterFailure).toBe(beforeSave);

      unmount();
      queryClient.clear();
    }
  }, 60000);

  it('preserves form state across multiple failures', async () => {
    const testCases = fc.sample(safeStringArb, 10);
    
    for (const fullName of testCases) {
      const initialData = {
        fullName,
        timezone: 'Africa/Lusaka',
        incomeFrequency: 'monthly',
        birthdayHideYear: false,
      };

      const { queryClient, wrapper } = createTestSetup(initialData);
      setupMockFetch(initialData);

      const { result, unmount } = renderHook(() => useProfileForm(), { wrapper });

      await waitFor(() => expect(result.current.isLoading).toBe(false), { timeout: 2000 });

      const beforeFailures = result.current.form.getValues().fullName;

      // Multiple failures
      for (let i = 0; i < 2; i++) {
        await act(async () => {
          await expect(result.current.saveProfile(result.current.form.getValues())).rejects.toMatchObject({ status: 500 });
        });
      }

      const afterFailures = result.current.form.getValues().fullName;
      expect(afterFailures).toBe(beforeFailures);

      unmount();
      queryClient.clear();
    }
  }, 60000);

  it('maintains dirty state after API failure', async () => {
    const testCases = fc.sample(fc.tuple(safeStringArb, safeStringArb), 10);
    
    for (const [originalName, modifiedName] of testCases) {
      const finalModified = originalName === modifiedName ? modifiedName + 'X' : modifiedName;

      const initialData = {
        fullName: originalName,
        timezone: 'Africa/Lusaka',
        incomeFrequency: 'monthly',
        birthdayHideYear: false,
      };

      const { queryClient, wrapper } = createTestSetup(initialData);
      setupMockFetch(initialData);

      const { result, unmount } = renderHook(() => useProfileForm(), { wrapper });

      await waitFor(() => expect(result.current.isLoading).toBe(false), { timeout: 2000 });

      // Modify
      await act(async () => {
        result.current.form.setValue('fullName', finalModified, { shouldDirty: true });
      });

      expect(result.current.isDirty).toBe(true);

      // Try to save
      await act(async () => {
        await expect(result.current.saveProfile(result.current.form.getValues())).rejects.toMatchObject({ status: 500 });
      });

      // Still dirty and value preserved
      expect(result.current.isDirty).toBe(true);
      expect(result.current.form.getValues().fullName).toBe(finalModified);

      unmount();
      queryClient.clear();
    }
  }, 60000);

  it('preserves nested object fields on API failure', async () => {
    const testCases = fc.sample(safeStringArb, 10);
    
    for (const fullName of testCases) {
      const initialData = {
        fullName,
        timezone: 'Africa/Lusaka',
        incomeFrequency: 'monthly',
        birthdayHideYear: false,
        address: { country: 'Zambia', city: 'Lusaka' },
      };

      const { queryClient, wrapper } = createTestSetup(initialData);
      setupMockFetch(initialData);

      const { result, unmount } = renderHook(() => useProfileForm(), { wrapper });

      await waitFor(() => expect(result.current.isLoading).toBe(false), { timeout: 2000 });

      const countryBefore = result.current.form.getValues().address?.country;
      expect(countryBefore).toBe('ZM');

      await act(async () => {
        await expect(result.current.saveProfile(result.current.form.getValues())).rejects.toMatchObject({ status: 500 });
      });

      expect(result.current.form.getValues().address?.country).toBe(countryBefore);

      unmount();
      queryClient.clear();
    }
  }, 60000);

  it('allows retry after failure without data loss', async () => {
    const testCases = fc.sample(safeStringArb, 10);
    
    for (const fullName of testCases) {
      const initialData = {
        fullName,
        timezone: 'Africa/Lusaka',
        incomeFrequency: 'monthly',
        birthdayHideYear: false,
      };

      const { queryClient, wrapper } = createTestSetup(initialData);
      const attempts = setupMockFetch(initialData, attempt => attempt === 1);

      const { result, unmount } = renderHook(() => useProfileForm(), { wrapper });

      await waitFor(() => expect(result.current.isLoading).toBe(false), { timeout: 2000 });

      const beforeAttempts = result.current.form.getValues().fullName;

      // First attempt fails
      await act(async () => {
        await expect(result.current.saveProfile(result.current.form.getValues())).rejects.toMatchObject({ status: 500 });
      });

      expect(attempts()).toBe(1);
      expect(result.current.form.getValues().fullName).toBe(beforeAttempts);

      // Second attempt succeeds
      await act(async () => {
        await result.current.saveProfile(result.current.form.getValues());
      });

      expect(attempts()).toBe(2);
      expect(result.current.form.getValues().fullName).toBe(beforeAttempts);

      unmount();
      queryClient.clear();
    }
  }, 60000);
});
