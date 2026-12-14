# Túnel de Sites en Linux — RCF-053

## Alcance

Solicitud del Propietario del 2026-12-14: mantener ChatGPT Sites disponible con
esta PC apagada, trasladando conector y publicador a `192.168.20.13`. Conservar
la publicación, audiencia, credenciales, API y datos de `rcfito`. No modificar
los otros túneles, contenedores o bases del servidor.

## Arquitectura

Sites conserva su Worker y la ruta `/supabase`. El registro R2 sigue aceptando
solo destinos HTTPS Quick Tunnel y vence en 120 segundos. El nuevo runtime
Linux supervisa su propio proceso cloudflared y renueva el registro cada 30
segundos, usando exclusivamente la URL emitida por ese proceso. No monta el
socket Docker. Las credenciales se leen de un archivo privado, nunca de
argumentos o variables de entorno con sus valores.

[Compose Linux](../compose.tunnel-linux.yaml) contiene dos servicios nuevos:
`rcfito-linux-api-proxy` y `rcfito-linux-connector`. Solo el proxy se conecta a
`pg-network`, para alcanzar `rcfito-postgres-api:8081`; el conector solo comparte
la red dedicada del túnel. No hay puertos nuevos publicados. Nginx mantiene las
guardas de rutas/CORS y no expone administración de cuentas ni PostgreSQL.

Las imágenes base están fijadas por digest. Ambos servicios tienen
`restart: unless-stopped`; el Docker existente del servidor debe estar habilitado
al arranque. El runtime, sin privilegios y con raíz de solo lectura, termina si
muere su hijo para que Docker lo reconstruya. Estado efímero y archivos
temporales viven en tmpfs. No se reinicia Docker ni el servidor compartido para
probar la instalación.

## Instalación y corte

Preparar una imagen del [runtime](../scripts/linux-tunnel-runtime.mjs) desde
[Dockerfile.tunnel](../infra/postgres/Dockerfile.tunnel). Transferir solo fuentes
necesarias e imagen identificada; verificar su hash en Linux. La configuración
operativa explícita parte de [tunnel.env.example](../infra/postgres/tunnel.env.example).

La configuración privada existente del publicador se transfiere por stdin SSH,
sin imprimirla ni rotarla. Directorio privado 0700 y archivo 0600/UID1000.
Conservar el original Windows para recuperación, sin dejar ambos publicadores
activos. Antes de la primera publicación Linux, pausar persistentemente la tarea
Windows mediante `scripts/tunnel-publisher-task.ps1 stop`. Su supervisor respeta
la pausa; no volver a ejecutar `install` salvo recuperación explícita.

Iniciar el Compose con su archivo de entorno explícito. No utilizar las acciones
`start/site-config` de `backend-tunnel.mjs`, que administran la instalación antigua
de Windows. Después de confirmar salud Linux, detener exclusivamente los dos
contenedores del proyecto Windows `rcfito-tunnel`; conservar datos y configuración.

## Verificación y recuperación

`npm run test:tunnel-linux` comprueba el runtime con fixtures, sin credenciales o
datos reales. `scripts/linux-tunnel-check.mjs` recibe explícitamente el estado
Linux y la configuración privada/pública; no consulta Docker de esta PC. Verifica
HTTPS, guardas y el proxy de Sites sin crear cuentas ni registros de negocio.

La aceptación requiere Windows pausado y su conector detenido, renovaciones
durante más de 120 segundos, y cambio de URL/registro tras reiniciar únicamente
el conector Linux. Comprobar políticas de reinicio, estado healthy y ausencia de
cambios en identidades/inicios/reinicios de los contenedores preexistentes.
Un reinicio de contenedor no demuestra un reinicio completo del servidor.

Para recuperar Windows, detener primero el conector Linux. Validar que el proxy
Windows continúa apuntando a la misma API nativa, arrancar solo su grupo y
reanudar explícitamente su publicador. Nunca mantener dos escritores del registro.

Quick Tunnel cambia de dirección al reconstruirse y no garantiza disponibilidad;
el publicador adapta Sites sin republicar el frontend. Se conserva el servicio
gratuito existente. [Límites oficiales](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/).

## Estado y evidencia

Instalación y verificaciones de cierre pendientes. No se atribuye independencia
de la PC hasta completar la prueba con su conector/publicador detenidos.
