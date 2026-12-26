# Changelog

Todos los cambios notables en este proyecto serán documentados en este archivo.

El formato está basado en [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
y este proyecto adhiere a [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Sin publicar]

### Changed
- Electron 28 → 45 (la última estable): corrige las vulnerabilidades conocidas del 28. El vigilante del portapapeles usa la API asíncrona nueva (`clipboard.read()`); los archivos copiados se leen como `text/uri-list` en todos los sistemas.
- Las imágenes locales usan `protocol.handle` y URLs `local-image://file/<ruta codificada>`, que funcionan con rutas de Windows.

### Changed (dependencias)
- Interfaz: Vite 8, i18next 27, react-i18next 18, react-image-crop 12, ESLint 10 y el resto de paquetes del frontend a su última versión compatible. Backend: Express 5, Helmet 9, express-rate-limit 8, dotenv 18.

### Removed
- API del preload sin uso (`copyImage`, `searchHistory`, `getClipboardItems`, `openImageViewer`, `openCodeEditor`, eventos de subida sin emisor) y sus manejadores en el proceso principal.
- 107 claves de traducción sin referencias.
- Código sin uso: ventanas `AboutModal`, `ContextMenu`, `OCRModal` y `OnboardingTour`, `config.ts`, imports y funciones sin llamadas, y las dependencias `node-gyp`, `framer-motion`, `vitest` y `@vitest/coverage-v8`.

### Fixed
- El historial y la sesión sobreviven a la actualización y al reinicio; cada cuenta ve solo el suyo.
- Los favoritos y demás cambios sucesivos se sincronizan; se sube todo lo copiado aunque se esté viendo otro dispositivo.
- La sincronización automática vuelve a funcionar tras cerrar e iniciar sesión.
- Copiar textos muy grandes ya no congela la ventana.
- Borrar un item nunca elimina archivos fuera de las carpetas de imágenes de la app.
- El OCR funciona sin internet.
- Copiar de nuevo algo lo sube al principio de la lista.
- Si el historial está ocupado por otro programa, la app avisa y permite reintentar.

### Changed
- Menos memoria: los listados cargan fragmentos y las imágenes antiguas pasan de la base a archivos.
- La versión de Microsoft Store ya no busca actualizaciones por su cuenta.

## [1.2.6] - 2026-04-07

### Fixed
- **Registro de usuarios**: Corregido error donde el frontend siempre enviaba peticiones a `/auth/login` incluso en modo registro, causando el error "invalid credentials" al crear nuevas cuentas.
  - Ahora diferencia correctamente entre:
    - **Login**: `POST /auth/login` (email, password)
    - **Registro**: `POST /auth/register` (name, email, password)

## [1.2.5] - 2026-04-06

### Added
- **Sistema de compartir en tiempo real**: Implementación completa de WebSocket para compartir items del portapapeles entre usuarios
  - Backend: Socket.io namespace `/sharing`, tabla `shared_items`, eventos personalizados
  - Frontend: Componentes `SharingManager`, `ShareItemModal`, `SharingNotification`
  - Funcionalidades: Enviar, recibir, aceptar y rechazar items compartidos

### Fixed
- **Card hover en tema claro**: Corregido color de hover que se volvía negro en lugar de gris
- **Vulnerabilidad de axios**: Actualizado de versión 1.10.0 a 1.14.0 (evitando versión comprometida 1.14.1)

### Changed
- **Documentación backend**: README.md completamente reescrito con documentación completa
- **Compatibilidad frontend-backend**: Análisis y plan de fixes para endpoints faltantes

## [1.2.0] - 2026-04-05

### Added
- **Sincronización multi-dispositivo**: Funcionalidad básica de sincronización
- **Sistema de favoritos**: Marcado y sincronización de items favoritos
- **Internacionalización**: Soporte para español e inglés

### Changed
- **Arquitectura de base de datos**: Mejoras en modelos y relaciones
- **Sistema de autenticación**: JWT tokens con refresh tokens

## [1.0.0] - 2026-03-15

### Added
- **Lanzamiento inicial**: Aplicación de portapapeles multiplataforma
- **Funcionalidades básicas**:
  - Copiar y pegar texto/imágenes
  - Historial de portapapeles
  - Búsqueda y filtrado
  - Interfaz de usuario moderna
  - Soporte para Windows, macOS y Linux