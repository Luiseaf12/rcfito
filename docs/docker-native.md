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

Instalación Linux completada y comprobada en LAN el 2026-12-14. Dominio público
y navegador pendientes de la configuración manual de Cloudflare; Sites continúa
activo. Las imágenes `eljeque/rcfito-web:cdc7da622d4d` y
`eljeque/rcfito-api:cdc7da622d4d` corresponden a la fuente
`cdc7da622d4d3c029366f7155619dc960bc4cdf0`, con revisión OCI y transferencia
verificadas. Los cambios posteriores de cierre afectan documentación y comprobadores.

CI de esa revisión aprobó estándar, regresión 411/411, 47 pruebas nativas,
13 del runtime Linux, tipos/build, 49 SQL/108 HTTP y 32 controles Docker.
[CI PostgreSQL/Linux](https://github.com/Luiseaf12/rcfito/actions/runs/49388049809) y
[CI de imágenes/aplicación](https://github.com/Luiseaf12/rcfito/actions/runs/49388049747).
El comprobador HTTPS añade cinco pruebas con fixtures.

Los 62 controles HTTPS LAN aprobaron antes y después de reiniciar solo los
servicios nuevos: 24 controles funcionales y hashes exactos de 38 recursos. TLS
verificó identidad, cadena y SNI para rc.passa.com.mx; no se omitió validación
del certificado. Ambos contenedores quedaron healthy y con reinicio automático.
El código desplegado de los 11 módulos del servidor coincide byte por byte con
el candidato; la aplicación reutiliza Auth/PostgreSQL sin modificar sus servicios.

El objeto cifrado de IA se copió sin sobrescritura, conservando bytes y raíz.
Su descifrado, modelo/revisión y persistencia tras reinicio se comprobaron desde
la aplicación instalada. No hubo inferencia real ni acceso con contraseñas de
personas; Auth/RLS/login se probaron con fixtures aislados y PostgreSQL real.
La configuración original continúa en Sites y no se modificó.

La recuperación temporal se publicó en Sites 53 y se retiró en Sites 54
(fuente cdc7da6, despliegue appgdep_6b2055c2ad448191ad70b73ab36a6474).
Salud nativa de Sites: 200; la ruta retirada devuelve 404 a GET y 405 incluso
al POST con secreto operativo. Se conservaron audiencia pública, R2 y publicador.

La comparación del servidor registró 28 contenedores previos idénticos y una
recreación concurrente del proyecto separado chatbot-passa. Esa diferencia se
conserva en el diagnóstico; no se afirma identidad global sin cambios ni se
revirtió el servicio ajeno. El archivo default de Nginx se conservó y solo se
agregó el bloque rc.passa.com.mx mediante recarga sin reiniciar su contenedor.

Recibos locales en `.artifacts/full-linux/`: imágenes, proxy, 62 controles LAN
antes/después, continuidad de Sites y comparación del servidor. Los recibos de
exportación/importación y persistencia de IA están en su subcarpeta privada.
DNS y ruta Cloudflare siguen pendientes: no se atribuye acceso público ni QA
de navegador del dominio hasta que el Propietario los configure.
