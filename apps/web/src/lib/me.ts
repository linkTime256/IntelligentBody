import { createContext, useContext } from 'react';
import type { UserView } from './api.ts';

export const MeContext = createContext<{ user: UserView; setUser: (u: UserView) => void }>({
  user: { id: '', username: '', display_name: '', role: 'member', disabled: false, created_at: '', last_login_at: null },
  setUser: () => {},
});
export const useMe = () => useContext(MeContext);

// 桌面通知：用户在账号菜单里打开后，任务需要确认或完成时提醒（页面在后台时）
const KEY = 'zq-notify';
export const notifyOn = () => {
  try {
    return localStorage.getItem(KEY) === '1' && 'Notification' in window && Notification.permission === 'granted';
  } catch {
    return false;
  }
};
export async function setNotify(on: boolean) {
  if (on && 'Notification' in window && Notification.permission !== 'granted') {
    const p = await Notification.requestPermission();
    if (p !== 'granted') return false;
  }
  try {
    localStorage.setItem(KEY, on ? '1' : '0');
  } catch {}
  return on;
}
export function notify(title: string, body: string, hash: string) {
  if (!notifyOn() || !document.hidden) return;
  try {
    const n = new Notification(title, { body, icon: '/favicon.svg', tag: hash });
    n.onclick = () => {
      window.focus();
      location.hash = hash;
      n.close();
    };
  } catch {}
}
