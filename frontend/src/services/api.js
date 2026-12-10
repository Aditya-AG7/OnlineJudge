import {
  REQUEST_TIMEOUTS_MS,
  resolveApiBaseUrl,
  parseRetryAfterSeconds,
  formatApiErrorMessage,
} from '../config/runtimeConfig.js';

const API_BASE = resolveApiBaseUrl();

function combineAbortSignals(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let abortedByCaller = false;

  const onExternalAbort = () => {
    abortedByCaller = true;
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      abortedByCaller = true;
      controller.abort();
      return {
        signal: controller.signal,
        cleanup: () => {},
        didTimeout: () => false,
        didCallerAbort: () => true,
      };
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let timer = null;
  if (Number.isInteger(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    cleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
    didTimeout: () => timedOut,
    didCallerAbort: () => abortedByCaller,
  };
}

/**
 * Common fetch wrapper with bounded timeouts, cancellation, Retry-After inspection, and structured errors.
 */
export async function request(endpoint, options = {}, requestMeta = {}) {
  const {
    timeoutMs = REQUEST_TIMEOUTS_MS.DEFAULT,
    action = 'request',
    fetchFn = globalThis.fetch,
  } = requestMeta;

  const token = typeof localStorage !== 'undefined' ? localStorage.getItem('oj_token') : null;

  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };

  const { signal, cleanup, didTimeout, didCallerAbort } = combineAbortSignals(
    options.signal,
    timeoutMs
  );

  const config = {
    ...options,
    headers,
    signal,
  };

  const url = endpoint.startsWith('/') ? `${API_BASE}${endpoint}` : `${API_BASE}/${endpoint}`;

  try {
    const response = await fetchFn(url, config);
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      if (response.status === 401 && typeof localStorage !== 'undefined') {
        localStorage.removeItem('oj_token');
        localStorage.removeItem('oj_user');
      }

      const rawRetryAfter = response.headers?.get?.('Retry-After') || null;
      const retryAfterSeconds = parseRetryAfterSeconds(rawRetryAfter);
      const serverMessage = typeof data.error === 'string'
        ? data.error
        : typeof data.message === 'string'
          ? data.message
          : '';

      const formattedMessage = formatApiErrorMessage({
        status: response.status,
        serverMessage,
        retryAfterSeconds,
        action,
      });

      const err = new Error(formattedMessage);
      err.status = response.status;
      err.serverMessage = serverMessage;
      err.retryAfterSeconds = retryAfterSeconds;
      err.isTimeout = response.status === 504;
      err.isNetworkError = false;
      err.isCancelled = false;
      throw err;
    }

    return data;
  } catch (err) {
    if (err && typeof err.status === 'number') {
      throw err;
    }

    if (didCallerAbort()) {
      const cancelErr = new Error('Request was cancelled');
      cancelErr.status = null;
      cancelErr.isCancelled = true;
      cancelErr.isTimeout = false;
      cancelErr.isNetworkError = false;
      throw cancelErr;
    }

    if (didTimeout()) {
      const timeoutErr = new Error(
        formatApiErrorMessage({ isTimeout: true, action })
      );
      timeoutErr.status = null;
      timeoutErr.isCancelled = false;
      timeoutErr.isTimeout = true;
      timeoutErr.isNetworkError = false;
      throw timeoutErr;
    }

    const netErr = new Error(
      formatApiErrorMessage({ isNetworkError: true, action })
    );
    netErr.status = null;
    netErr.isCancelled = false;
    netErr.isTimeout = false;
    netErr.isNetworkError = true;
    throw netErr;
  } finally {
    cleanup();
  }
}

export const authAPI = {
  async register(userData) {
    return request('/register', {
      method: 'POST',
      body: JSON.stringify(userData),
    });
  },

  async login(credentials) {
    return request('/login', {
      method: 'POST',
      body: JSON.stringify(credentials),
    });
  },

  async getProfile() {
    return request('/profile', {
      method: 'GET',
    });
  },
};

export const adminAPI = {
  async getUsers() {
    return request('/admin/users', {
      method: 'GET',
    });
  },

  async updateUserRole(userId, role) {
    return request(`/admin/users/${userId}/role`, {
      method: 'PATCH',
      body: JSON.stringify({ type: role }),
    });
  },
};

export const problemAPI = {
  async getProblems() {
    return request('/problems', {
      method: 'GET',
    });
  },

  async getProblemById(id) {
    return request(`/problems/${id}`, {
      method: 'GET',
    });
  },

  async createProblem(problemData) {
    return request('/problems', {
      method: 'POST',
      body: JSON.stringify(problemData),
    });
  },

  async addTestCase(problemId, testCaseData) {
    return request(`/problems/${problemId}/testcases`, {
      method: 'POST',
      body: JSON.stringify(testCaseData),
    });
  },
};

export const compileAPI = {
  /**
   * Execute user code against a single stdin payload (POST /run).
   */
  async runCode(data, options = {}) {
    return request(
      '/run',
      {
        method: 'POST',
        body: JSON.stringify(data),
        signal: options.signal,
      },
      {
        timeoutMs: REQUEST_TIMEOUTS_MS.RUN,
        action: 'run',
        fetchFn: options.fetchFn,
      }
    );
  },
};

export const submissionAPI = {
  /**
   * Submit code for full problem evaluation (POST /submissions).
   */
  async submitCode(data, options = {}) {
    return request(
      '/submissions',
      {
        method: 'POST',
        body: JSON.stringify(data),
        signal: options.signal,
      },
      {
        timeoutMs: REQUEST_TIMEOUTS_MS.SUBMIT,
        action: 'submit',
        fetchFn: options.fetchFn,
      }
    );
  },

  async getSubmissionById(id, options = {}) {
    return request(
      `/submissions/${id}`,
      {
        method: 'GET',
        signal: options.signal,
      },
      {
        timeoutMs: REQUEST_TIMEOUTS_MS.DEFAULT,
        action: 'request',
        fetchFn: options.fetchFn,
      }
    );
  },

  async getSubmissions(params = {}, options = {}) {
    const query = new URLSearchParams(params).toString();
    return request(
      `/submissions${query ? `?${query}` : ''}`,
      {
        method: 'GET',
        signal: options.signal,
      },
      {
        timeoutMs: REQUEST_TIMEOUTS_MS.DEFAULT,
        action: 'request',
        fetchFn: options.fetchFn,
      }
    );
  },
};

export const formatAPI = {
  async formatCode(data, options = {}) {
    return request(
      '/format',
      {
        method: 'POST',
        body: JSON.stringify(data),
        signal: options.signal,
      },
      {
        timeoutMs: REQUEST_TIMEOUTS_MS.FORMAT,
        action: 'format',
        fetchFn: options.fetchFn,
      }
    );
  },
};

export const aiAPI = {
  async getHint(data, options = {}) {
    return request(
      '/ai/hint',
      {
        method: 'POST',
        body: JSON.stringify(data),
        signal: options.signal,
      },
      {
        timeoutMs: REQUEST_TIMEOUTS_MS.DEFAULT,
        action: 'request',
        fetchFn: options.fetchFn,
      }
    );
  },
};
