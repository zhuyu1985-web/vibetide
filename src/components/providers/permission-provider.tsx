"use client";

import { createContext, useContext, useMemo, useState } from "react";

interface PermissionContextValue {
  permissions: string[];
  isSuperAdmin: boolean;
}

const PermissionContext = createContext<PermissionContextValue>({
  permissions: [],
  isSuperAdmin: false,
});

export function PermissionProvider({
  permissions,
  isSuperAdmin,
  children,
}: {
  permissions: string[];
  isSuperAdmin: boolean;
  children: React.ReactNode;
}) {
  // permissions 由服务端组件（dashboard layout）传进来，路由刷新时每次都是一个新的数组。
  // 这里按内容（而不是按数组引用）判断它有没有变：内容没变就继续用上一次的数组和 value，
  // 避免 Provider 每次 render 都让所有 usePermissions() 消费方重渲。
  const permissionsKey = permissions.join(",");
  const [seenPermissions, setSeenPermissions] = useState({
    key: permissionsKey,
    permissions,
  });
  if (seenPermissions.key !== permissionsKey) {
    setSeenPermissions({ key: permissionsKey, permissions });
  }
  const value = useMemo(
    () => ({ permissions: seenPermissions.permissions, isSuperAdmin }),
    [seenPermissions.permissions, isSuperAdmin],
  );
  return (
    <PermissionContext.Provider value={value}>
      {children}
    </PermissionContext.Provider>
  );
}

export function usePermissions() {
  return useContext(PermissionContext);
}
