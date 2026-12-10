import React, { createContext, useContext, useState, useEffect } from 'react';
import { authAPI } from '../services/api';

const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(null);
  const [loading, setLoading] = useState(true);

  // Initialize auth state from localStorage on initial render
  useEffect(() => {
    const initAuth = async () => {
      const storedToken = localStorage.getItem('oj_token');
      const storedUser = localStorage.getItem('oj_user');

      if (storedToken && storedUser) {
        try {
          const parsedUser = JSON.parse(storedUser);
          setToken(storedToken);
          setUser(parsedUser);

          // Verify token validity by calling profile API
          await authAPI.getProfile();
        } catch (err) {
          if (err?.status === 401) {
            console.warn('Session expired or invalid token:', err);
            logout();
          } else {
            // Preserve token across temporary 429/503/504 or offline errors
            console.warn('Unable to verify session due to temporary backend error:', err?.message);
          }
        }
      }
      setLoading(false);
    };

    initAuth();
  }, []);

  const login = async (username, password) => {
    const data = await authAPI.login({ username, password });
    if (data.token && data.user) {
      localStorage.setItem('oj_token', data.token);
      localStorage.setItem('oj_user', JSON.stringify(data.user));
      setToken(data.token);
      setUser(data.user);
    }
    return data;
  };

  const register = async (userData) => {
    const data = await authAPI.register(userData);
    if (data.token && data.user) {
      localStorage.setItem('oj_token', data.token);
      localStorage.setItem('oj_user', JSON.stringify(data.user));
      setToken(data.token);
      setUser(data.user);
    }
    return data;
  };

  const logout = () => {
    localStorage.removeItem('oj_token');
    localStorage.removeItem('oj_user');
    setToken(null);
    setUser(null);
  };

  const value = {
    user,
    token,
    loading,
    isAuthenticated: !!token && !!user,
    login,
    register,
    logout,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
