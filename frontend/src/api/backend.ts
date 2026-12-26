// Type definition for the exposed Electron API is in vite-env.d.ts

/**
 * Wrapper to make backend requests via Electron Main Process
 * This prevents the Renderer from handling network logic directly.
 */
export const backendRequest = async <T>(
  endpoint: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
  data?: unknown
): Promise<T> => {
  const config = {
    url: endpoint,
    method,
    data,
  };

  if (!window.electronAPI?.backend) {
    throw new Error('Electron backend API not available');
  }
  const response = await window.electronAPI.backend.request(config);

  if (!response.success) {
    throw new Error(response.error || `Request failed with status ${response.status}`);
  }

  return response.data as T;
};
