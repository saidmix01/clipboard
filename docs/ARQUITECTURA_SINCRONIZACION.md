# Sincronización y almacenamiento local

## Archivos en la carpeta de datos

| Archivo | Contenido |
|---|---|
| `copyfy-settings.json` | Cuenta activa, tokens cifrados con `safeStorage` y preferencias |
| `copyfy-<usuario>.sqlite` | Historial y dispositivos de una cuenta |
| `copyfy-v2.sqlite` | Historial sin cuenta |
| `*.bak` | Respaldo; se renueva como máximo cada 10 minutos y al salir |
| `images/`, `synced_images/` | Imágenes copiadas aquí y recibidas de otros equipos |

Al actualizar desde la 1.2.8 con sesión iniciada, el historial de `copyfy-v2.sqlite` pasa a la
cuenta y el original queda como `copyfy-v2.sqlite.antes-de-separar`. El historial sin cuenta pasa
a la primera cuenta que inicia sesión en el equipo; las siguientes no lo reciben.

## Ciclo de sincronización (`backend/SyncEngine.ts`)

Corre cada 30 segundos con sesión iniciada, al recuperar la conexión y con "Sincronizar".

1. **Envío**: todos los items con `Pending = 1`, sin importar qué dispositivo se esté viendo.
   `PUT /clipboard/:id` lleva `baseVersion`, la última versión conocida del servidor.
2. **Recepción**: páginas con cursor `updatedAt|id` de este equipo y del que se esté viendo.

Si el servidor responde 409, gana la edición más reciente. Si un item cambia mientras se envía,
sigue pendiente. Un ciclo iniciado con una sesión se descarta si la sesión cambia.
Los envíos fallidos se reintentan con espera creciente de 30 segundos a 1 hora.

## Listados

`getItems` devuelve los primeros 300 caracteres y el tamaño. El contenido completo se pide por id
al copiar o abrir. No conviene enviar contenidos completos a la interfaz: era la causa principal
del consumo de memoria.
