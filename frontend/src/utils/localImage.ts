// Convierte una ruta de archivo (o una URL antigua local-image://ruta) en una URL
// que Electron entiende también con rutas de Windows (C:\Users\...).
export function toLocalImageUrl(value: string): string {
  if (value.startsWith('local-image://file/')) return value
  let raw = value
  if (value.startsWith('local-image://')) {
    raw = value.slice('local-image://'.length)
  } else if (value.startsWith('file://')) {
    try {
      raw = decodeURIComponent(value.slice('file://'.length)).replace(/^\/(?=[A-Za-z]:)/, '')
    } catch {
      raw = value.slice('file://'.length)
    }
  }
  return 'local-image://file/' + encodeURIComponent(raw)
}
