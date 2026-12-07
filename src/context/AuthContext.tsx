import React, { createContext, useContext, useState, useEffect } from 'react';
import { safeFetchJson } from '../utils/api';
import { User } from '../types';

const CUSTOMER_TOKEN_KEY = 'atal_customer_token';
const ADMIN_TOKEN_KEY = 'atal_admin_token';
const LEGACY_TOKEN_KEY = 'atal_auth_token';

function isStaffRole(role?: string | null): boolean {
  return role === 'admin' || role === 'staff' || role === 'employee';
}

interface AuthContextType {
  // Customer portal state (isolated from Admin/Staff)
  user: User | null;
  token: string | null;
  isLoading: boolean;
  login: (email: string, pass: string) => Promise<{ success: boolean; user?: User; error?: string }>;
  register: (name: string, email: string, pass: string, confirm_pass: string, phone: string) => Promise<{ success: boolean; user?: User; error?: string }>;
  logout: () => void;
  openAuthModal: (mode?: 'login' | 'register') => void;
  closeAuthModal: () => void;
  isAuthModalOpen: boolean;
  authModalMode: 'login' | 'register';

  // Admin & Staff portal state (completely separate from Customer session)
  adminUser: User | null;
  adminToken: string | null;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  isStaff: boolean;
  isEmployee: boolean;
  isAdminLoading: boolean;
  adminLogin: (email: string, pass: string) => Promise<{ success: boolean; user?: User; error?: string }>;
  adminLogout: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Clean up legacy shared token key once on initialization so admin & customer sessions never bleed across portals
  useEffect(() => {
    try {
      localStorage.removeItem(LEGACY_TOKEN_KEY);
    } catch {
      // Ignore storage restrictions
    }
  }, []);

  // Customer Auth State
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(() => {
    try {
      return localStorage.getItem(CUSTOMER_TOKEN_KEY);
    } catch {
      return null;
    }
  });
  const [isLoading, setIsLoading] = useState<boolean>(() => {
    try {
      return Boolean(localStorage.getItem(CUSTOMER_TOKEN_KEY));
    } catch {
      return false;
    }
  });
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<'login' | 'register'>('login');

  // Admin & Staff Auth State
  const [adminUser, setAdminUser] = useState<User | null>(null);
  const [adminToken, setAdminToken] = useState<string | null>(() => {
    try {
      return localStorage.getItem(ADMIN_TOKEN_KEY);
    } catch {
      return null;
    }
  });
  const [isAdminLoading, setIsAdminLoading] = useState<boolean>(() => {
    try {
      return Boolean(localStorage.getItem(ADMIN_TOKEN_KEY));
    } catch {
      return false;
    }
  });

  // Verify Customer token
  useEffect(() => {
    let active = true;
    async function loadCustomerMe() {
      if (!token) {
        setUser(null);
        setIsLoading(false);
        return;
      }
      setIsLoading(true);
      try {
        const { ok, data } = await safeFetchJson<{ user?: User }>('/api/auth/me', {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        });
        if (!active) return;
        if (ok && data?.user && data.user.role === 'customer') {
          setUser(data.user);
        } else {
          localStorage.removeItem(CUSTOMER_TOKEN_KEY);
          setToken(null);
          setUser(null);
        }
      } catch {
        // Keep current token on transient network error
      } finally {
        if (active) setIsLoading(false);
      }
    }
    loadCustomerMe();
    return () => {
      active = false;
    };
  }, [token]);

  // Verify Admin / Staff token
  useEffect(() => {
    let active = true;
    async function loadAdminMe() {
      if (!adminToken) {
        setAdminUser(null);
        setIsAdminLoading(false);
        return;
      }
      setIsAdminLoading(true);
      try {
        const { ok, data } = await safeFetchJson<{ user?: User }>('/api/auth/me', {
          headers: { Authorization: `Bearer ${adminToken}` },
          cache: 'no-store',
        });
        if (!active) return;
        if (ok && data?.user && isStaffRole(data.user.role)) {
          setAdminUser(data.user);
        } else {
          localStorage.removeItem(ADMIN_TOKEN_KEY);
          setAdminToken(null);
          setAdminUser(null);
        }
      } catch {
        // Keep current admin token on transient network error
      } finally {
        if (active) setIsAdminLoading(false);
      }
    }
    loadAdminMe();
    return () => {
      active = false;
    };
  }, [adminToken]);

  // Sync login/logout within tabs of the same browser
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === CUSTOMER_TOKEN_KEY) {
        setToken(e.newValue);
        if (!e.newValue) setUser(null);
      } else if (e.key === ADMIN_TOKEN_KEY) {
        setAdminToken(e.newValue);
        if (!e.newValue) setAdminUser(null);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const login = async (email: string, pass: string) => {
    try {
      const { ok, data, error } = await safeFetchJson('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password: pass, portal: 'customer' }),
      });
      if (!ok || !data) {
        return { success: false, error: error || 'Failed to sign in' };
      }
      localStorage.setItem(CUSTOMER_TOKEN_KEY, data.token);
      setToken(data.token);
      setUser(data.user);
      setIsAuthModalOpen(false);
      return { success: true, user: data.user as User };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error' };
    }
  };

  const register = async (name: string, email: string, pass: string, confirm_pass: string, phone: string) => {
    try {
      const { ok, data, error } = await safeFetchJson('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ full_name: name, email: email.trim(), password: pass, confirm_password: confirm_pass, phone }),
      });
      if (!ok || !data) {
        return { success: false, error: error || 'Failed to create account' };
      }
      localStorage.setItem(CUSTOMER_TOKEN_KEY, data.token);
      setToken(data.token);
      setUser(data.user);
      setIsAuthModalOpen(false);
      return { success: true, user: data.user as User };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error' };
    }
  };

  const logout = () => {
    localStorage.removeItem(CUSTOMER_TOKEN_KEY);
    setToken(null);
    setUser(null);
  };

  const adminLogin = async (email: string, pass: string) => {
    try {
      const { ok, data, error } = await safeFetchJson('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password: pass, portal: 'admin' }),
      });
      if (!ok || !data) {
        return { success: false, error: error || 'Invalid admin or staff credentials' };
      }
      if (!isStaffRole(data.user?.role)) {
        return { success: false, error: 'Unauthorized: Admin or Staff account required' };
      }
      localStorage.setItem(ADMIN_TOKEN_KEY, data.token);
      setAdminToken(data.token);
      setAdminUser(data.user);
      return { success: true, user: data.user as User };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error' };
    }
  };

  const adminLogout = () => {
    localStorage.removeItem(ADMIN_TOKEN_KEY);
    setAdminToken(null);
    setAdminUser(null);
  };

  const openAuthModal = (mode: 'login' | 'register' = 'login') => {
    setAuthModalMode(mode);
    setIsAuthModalOpen(true);
  };

  const closeAuthModal = () => {
    setIsAuthModalOpen(false);
  };

  const adminFlag = isStaffRole(adminUser?.role);
  const staffFlag = adminUser?.role === 'staff' || adminUser?.role === 'employee';

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isLoading,
        login,
        register,
        logout,
        openAuthModal,
        closeAuthModal,
        isAuthModalOpen,
        authModalMode,
        adminUser,
        adminToken,
        isAdmin: adminFlag,
        isSuperAdmin: adminUser?.role === 'admin',
        isStaff: staffFlag,
        isEmployee: staffFlag,
        isAdminLoading,
        adminLogin,
        adminLogout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
};
