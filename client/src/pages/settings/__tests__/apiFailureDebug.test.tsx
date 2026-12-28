/**
 * Debug test to understand why form values are changing
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createTestQueryClient } from '@/test-utils/queryClient';
import { clearCsrfToken } from '@/lib/api';
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from '@/lib/operation-lifetime';
import { useProfileForm } from '../sections/ProfileSection/useProfileForm';
import { ownProfileFixture } from '../sections/ProfileSection/__tests__/profile-fixture';
import React from 'react';

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

describe('API Failure Debug', () => {
  let queryClient: ReturnType<typeof createTestQueryClient>;

  beforeEach(() => {
    queryClient = createTestQueryClient();
    clearCsrfToken();
    vi.clearAllMocks();
    activateOperationLifetime(createOperationLifetime({ subject: 'owner' }));
  });
  afterEach(() => {
    retireOperationLifetime();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      {children}
    </QueryClientProvider>
  );

  it('debugs form value changes', async () => {
    const testData = ownProfileFixture('owner', {
      fullName: '!',
      firstName: 'Test',
      lastName: 'Person',
      timezone: 'Africa/Lusaka',
      incomeFrequency: 'monthly' as const,
      birthdayHideYear: false,
    });

    const fetchCalls: string[] = [];
    let puts = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
      fetchCalls.push(url);
      if (url === '/api/csrf-token') return Response.json({ csrfToken: 'profile-token' });
      if (url === '/api/settings/profile') {
        if (options?.method !== 'PUT') return Response.json({ success: true, data: { profile: testData } });
        puts++;
        return Response.json({ success: false, error: { message: 'Internal server error' } }, { status: 500 });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));

    const { result } = renderHook(() => useProfileForm(), { wrapper });

    // Wait for initial data to load
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
      expect(result.current.canSave).toBe(true);
    }, { timeout: 2000 });

    const fullNameBefore = result.current.form.getValues().fullName;

    // Attempt to save (which will fail)
    await act(async () => {
      await expect(result.current.saveProfile(result.current.form.getValues())).rejects.toMatchObject({ status: 500 });
    });

    // Wait for mutation to complete
    await waitFor(() => {
      expect(result.current.isSubmitting).toBe(false);
    }, { timeout: 2000 });

    const fullNameAfter = result.current.form.getValues().fullName;

    expect(fetchCalls).toContain('/api/settings/profile');
    expect(fetchCalls).toContain('/api/csrf-token');
    expect(puts).toBe(1);

    expect(fullNameAfter).toBe(fullNameBefore);
  });
});
