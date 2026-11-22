import { getFirebaseIdToken } from './firebase';

const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');

export function apiUrl(path) {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${apiBaseUrl}${normalizedPath}`;
}

/**
 * Retrieves the Authorization Bearer header for the currently authenticated Firebase user
 * (customer or administrator). Returns an empty object if unauthenticated.
 *
 * @param {boolean} [forceRefresh=false]
 * @returns {Promise<{ Authorization?: string }>}
 */
export async function getAuthHeaders(forceRefresh = false) {
  try {
    const token = await getFirebaseIdToken(forceRefresh);
    if (token) {
      return { Authorization: `Bearer ${token}` };
    }
  } catch {
    // Fail safe to unauthenticated request
  }
  return {};
}

/**
 * Backward compatibility alias for customer requests.
 */
export const getCustomerAuthHeaders = getAuthHeaders;
