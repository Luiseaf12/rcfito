# RCFito completo en Docker — RCF-054

## Alcance confirmado

Solicitud del Propietario del 2026-12-14: instalar interfaz y servicios de
aplicación en `192.168.20.13`, con dominio `https://rc.passa.com.mx`, conservando
los datos, usuarios y permisos existentes. Sites sigue funcionando durante la
instalación y verificación. El Propietario configura Cloudflare manualmente.

No se importa ni inicializa PostgreSQL: se reutilizan `rcfito`, su API nativa
y sus sesiones/permisos. La preparación anterior de RCF-050 con Supabase no
describe este despliegue. La custodia de datos/autenticación sigue el
[contrato nativo](native-postgres.md); Sites conserva su [túnel Linux](linux-tunnel.md).

## Servicios y confianza

[Compose](../compose.linux.yaml) añade `rcfito-app-web` y `rcfito-app-api`.
El frontend Nginx sirve React y entrega `/api`, `/supabase` y configuración al
servicio de aplicación. Solo la aplicación se une a `pg-network` para consultar
`rcfito-postgres-api:8081`; no recibe la contraseña PostgreSQL. Su modo explícito
es `postgres`, manteniendo cuentas, tokens opacos y RLS en la API existente.

Ambos servicios usan UID1000, raíz de solo lectura, capacidades retiradas,
límites de memoria y reinicio unless-stopped. No publican puertos nuevos del host.
La red privada de aplicación es interna; solo el frontend pertenece a
`nsa-network` con alias `rcfito-linux-web`. Las peticiones al backend eliminan
Cookie, Origin e identidad de Sites y conservan únicamente cabeceras necesarias.
La aplicación valida Host/origen y bloquea rutas privadas/administrativas.

La configuración de IA se almacena cifrada en un directorio persistente dedicado.
Sus credenciales permanecen en archivos privados fuera de Git, imágenes y
contextos de build. La configuración pública contiene solo modo, ruta y marcador
público. El navegador cambia de origen, por lo que puede requerir otro login.

## Configuración de operación

Carpeta del servidor: `/home/administrator/rcfito-app`. El archivo explícito
`runtime.env` parte de [release.env.example](../infra/linux/release.env.example)
y fija imágenes por revisión, origen, rutas y clave pública. No usar ni modificar
el `.env` preexistente. Datos de aplicación en `private/api-data` (0700/UID1000)
y raíz de cifrado en `private/ai-root` (0600/UID1000).

Construir las imágenes con [compose.build.yaml](../infra/linux/compose.build.yaml)
desde el candidato comprobado; guardar revisiones OCI y hashes de transferencia.
En Linux, con los directorios y objetos preparados:

```sh
cd /home/administrator/rcfito-app
docker compose --env-file runtime.env -f compose.linux.yaml config --quiet
docker compose --env-file runtime.env -f compose.linux.yaml up -d --wait
docker compose --env-file runtime.env -f compose.linux.yaml ps
```

El bloque exterior dedicado de [Nginx](../infra/linux/nginx-edge.conf.example)
se agrega sin sustituir los otros sitios. Validar configuración antes de recargar
Nginx, sin reiniciar su contenedor. Conserva el certificado wildcard existente.
Guardar el archivo de dominio también en la carpeta de operación para restaurarlo
si una actualización futura recrea el proxy compartido.

## Cloudflare a cargo del Propietario

Los conectores existentes comparten el túnel
`0229b233-f064-4ad2-b238-dff53ea63838` y usan red host. Configurar en ese túnel:

| Campo | Valor |
| --- | --- |
| Hostname público | `rc.passa.com.mx` |
| Servicio | `HTTPS` — `https://localhost:443` |
| Origin Server Name | `rc.passa.com.mx` |
| HTTP Host Header | `rc.passa.com.mx` |
| Verificación TLS | Habilitada; el certificado vigente cubre `*.passa.com.mx`. |

El hostname requiere también su registro DNS hacia ese túnel. No se crea ni se
cambia DNS desde este despliegue. Antes del DNS se puede probar HTTPS desde la LAN
con resolución explícita del dominio al servidor, manteniendo validación TLS.
La verificación pública y de navegador depende de que termine esa configuración.

## Recuperación de IA y pruebas

Para conservar IA se recupera exclusivamente el objeto cifrado
`rcfito/ai-settings.json` y se mantiene su raíz original. La exportación temporal
del Worker exige el secreto operativo, rechaza navegador, acota ruta/tamaño y
vence; no entrega claves en claro. Se retira después de transferir los bytes y
comprobarlos. El importador usa creación condicional y rechaza sobrescribir.
Si el objeto no existe, registrar explícitamente que ambos orígenes siguen sin
configuración; no generar otra clave ni afirmar que se migró un objeto ausente.

Comparar descifrado y metadatos de configuración sin inferencia real. R2 y el
directorio Linux son almacenes independientes: modificaciones futuras de IA se
guardan en el sitio donde se realicen. Los datos de negocio permanecen compartidos.

`npm run test:linux-native` comprueba persistencia, cifrado, Auth/permisos y
handlers con proveedor simulado. `npm run qa:linux-native` verifica las imágenes
reales de frontend/aplicación con fixtures HTTP, sin publicar puertos. Además,
`npm run qa:native` comprueba PostgreSQL real: las 71 verificaciones HTTP originales
se conservan y se agregan 37 a través del servicio Linux, junto con 49 SQL.
Las pruebas usan recursos aislados identificados; no ejecutan fixtures en operación.

En operación comprobar TLS/Host/rutas, configuración pública, salud PostgreSQL,
rechazos sin sesión, recursos publicados y persistencia tras reiniciar solo los
servicios nuevos. Conservar Sites, sus credenciales, R2 y el publicador durante
las pruebas. Revertir la entrada nueva no requiere modificar la base compartida.

## Estado y evidencia

En verificación: infraestructura y runtime adaptados. Pendientes instalación,
recuperación cifrada, verificaciones locales/publicadas y CI del candidato final.
DNS y ruta Cloudflare dependen de la configuración manual del Propietario.
