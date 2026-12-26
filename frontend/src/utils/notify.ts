/**
 * Wrapper para notificaciones nativas del sistema operativo.
 * Reemplaza react-hot-toast con Electron Notification API.
 */

export function notify(body: string, title = 'CopyFy++') {
  const showNotification = window.electronAPI?.showNotification as
    | ((opts: { title: string; body: string }) => void)
    | undefined;
  showNotification?.({ title, body });
}

export function notifySuccess(body: string) {
  notify(body);
}

export function notifyError(body: string) {
  notify(body, 'CopyFy++ - Error');
}
