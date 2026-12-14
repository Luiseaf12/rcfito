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
El Propietario confirmó la configuración manual el 2026-12-14; la comprobación
pública posterior se registra en [Verificación pública](#verificación-pública).

## Recuperación de IA y pruebas

Para conservar IA se recupera exclusivamente el objeto cifrado
`rcfito/ai-settings.json` y se mantiene su raíz original. La exportación temporal
del Worker exige el secreto operativo, rechaza navegador, acota ruta/tamaño y
vence; no entrega claves en claro. Se retira después de transferir los bytes y
comprobarlos. El importador usa creación condicional y rechaza sobrescribir.
Si el objeto no existe, registrar explícitamente que ambos orígenes siguen sin
configuración; no generar otra clave ni afirmar que se migró un objeto ausente.

Durante la transferencia, comparar descifrado y metadatos sin inferencia real.
R2 y el directorio Linux son almacenes independientes: modificaciones futuras de IA se
guardan en el sitio donde se realicen. Los datos de negocio permanecen compartidos.

`npm run test:linux-native` comprueba persistencia, cifrado, Auth/permisos y
handlers con proveedor simulado. `npm run qa:linux-native` verifica las imágenes
reales de frontend/aplicación con fixtures HTTP, sin publicar puertos. Además,
`npm run qa:native` comprueba PostgreSQL real: las 71 verificaciones HTTP originales
se conservan y se agregan 59 a través del servicio Linux (37 originales y 22 de
arranque concurrente), junto con 49 SQL.
Las pruebas usan recursos aislados identificados; no ejecutan fixtures en operación.

En operación comprobar TLS/Host/rutas, configuración pública, salud PostgreSQL,
rechazos sin sesión, recursos publicados y persistencia tras reiniciar solo los
servicios nuevos. Conservar Sites, sus credenciales, R2 y el publicador durante
las pruebas. Revertir la entrada nueva no requiere modificar la base compartida.

## Estado y evidencia

RCF-054 cerrado: Cloudflare, login personal, navegación, recargas, permisos e IA
comprobados. El cliente corregido está publicado en Linux y Sites 55. Sites
permanece activo; los datos, usuarios y permisos se conservan.

### Instalación Linux y recuperación

Instalación completada y comprobada en LAN el 2026-12-14.
Las imágenes `eljeque/rcfito-web:cdc7da622d4d` y
`eljeque/rcfito-api:cdc7da622d4d` corresponden a la fuente
`cdc7da622d4d3c029366f7155619dc960bc4cdf0`, con revisión OCI y transferencia
verificadas. Esa instalación se conserva como evidencia. La corrección del cliente
se libera por separado y no requiere cambiar la API ni la base de datos.

CI de esa revisión aprobó estándar, regresión 411/411, 47 pruebas nativas,
13 del runtime Linux, tipos/build, 49 SQL/108 HTTP y 32 controles Docker.
[CI PostgreSQL/Linux](https://github.com/Luiseaf12/rcfito/actions/runs/49388049809) y
[CI de imágenes/aplicación](https://github.com/Luiseaf12/rcfito/actions/runs/49388049747).
La CI de cierre de `54fd354702bfc961a20f08c1c8a792f28479ba93` también quedó
aprobada. Estos resultados son históricos: no certifican los cambios actuales.

Los 62 controles HTTPS LAN aprobaron antes y después de reiniciar solo los
servicios nuevos: 24 controles funcionales y hashes exactos de 38 recursos. TLS
verificó identidad, cadena y SNI para rc.passa.com.mx; no se omitió validación
del certificado. Ambos contenedores quedaron healthy y con reinicio automático.
El código desplegado de los 11 módulos del servidor coincide byte por byte con
la fuente de instalación; la aplicación reutiliza Auth/PostgreSQL sin modificar
sus servicios.

El objeto cifrado de IA se copió sin sobrescritura, conservando bytes y raíz.
Su descifrado, modelo/revisión y persistencia tras reinicio se comprobaron desde
la aplicación instalada. En esa instalación no hubo inferencia real ni acceso con
contraseñas de personas; Auth/RLS/login se probaron con fixtures aislados y PostgreSQL real.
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

Recibos locales de instalación en `.artifacts/full-linux/`: imágenes, proxy,
62 controles LAN antes/después, continuidad de Sites y comparación del servidor. Los recibos de
exportación/importación y persistencia de IA están en su subcarpeta privada.

### Verificación pública

El 2026-12-14, después de la configuración manual de Cloudflare, aprobaron
62 controles HTTPS mediante DNS normal: 24 funcionales y 38 recursos.
TLS verificó cadena, identidad y SNI de rc.passa.com.mx. Recibo local:
`.artifacts/public-verification/https-final.json`.

Para una nueva comprobación, usar el manifiesto del build instalado y otro
archivo de salida, conservando los recibos anteriores:

```sh
node scripts/linux-deployment-check.mjs --manifest .artifacts/full-linux/public-assets.json --output .artifacts/public-verification/https-new-check.json
```

Los 37 recursos no HTML mantienen su SHA exacto. Para `/` y `/index.html` se
valida el SHA del HTML fuente después de comprobar exclusivamente el par de
scripts Cloudflare observado, con dos disposiciones fijadas por hash completo.
Solo varían los dos Ray coincidentes con `CF-Ray` y su timestamp base64 canónico
dentro de la ventana de frescura; código, atributos, orden, espacios y saltos siguen
fijados. El recibo distingue `rawSha256`, `projectSha256` y
`edgeAdditionsValidated`. Las 14 pruebas del comprobador y una revisión
independiente aprobaron sin bloqueantes. Los recibos de los rechazos previos
se conservaron; no se relajó el hash del proyecto ni el de los demás recursos.

La verificación autenticada aprobó 20 controles mediante sesiones operativas
de cinco minutos emitidas para administrador y lector: identidad/perfil,
agrícolas asignadas, RLS y denegaciones de escritura/IA del lector. Una llamada
real al proveedor, con entrada sintética, comprobó IA mediante la prueba de
configuración sin `PUT`; revisión y `testedAt` quedaron intactos. Se comprobó
rotación de refresh y logout del lector, y se revocaron ambas familias temporales.
No se guardaron datos de negocio ni configuración. Recibo local de metadatos, sin tokens:
`.artifacts/public-verification/private/auth-ai-receipt.json`.

El Propietario cambió su contraseña desde la terminal privada y confirmó su
entrada en el dominio. El navegador observó sesión y menús de administrador,
usuarios/asignaciones, búsqueda/paginación/detalle de catálogo, proyectos,
aplicaciones/detalle, grupos, consultas y captura IA. La prueba de conexión IA
desde esa sesión respondió; recargar su estado conservó la configuración y la
fecha de prueba guardada. No se guardaron datos de negocio ni preferencias.

La recarga reprodujo un fallo intermitente: las 30 consultas de arranque y la
apariencia exceden el límite de 16 solicitudes de los HTTP wrappers. El 503 vacío
se clasificaba como error de red y el workspace incompleto mostraba cero menús.
El cliente nativo limita a cuatro solicitudes simultáneas y conserva el estado
HTTP cuando el error no contiene JSON. Comprueba la vigencia al conceder cupo,
renueva fuera de ese cupo y cancela operaciones pendientes al cerrar sesión o
cambiar de identidad. Cada consulta se envía una vez, sin cambiar límites del
servidor, Auth, RLS ni permisos. La reproducción y el recorrido previo
se conservan en `.artifacts/public-verification/ui-before-fix.json`.

### Cierre de verificación

Corrección publicada desde `a04539a46a5fab938412a9b75c2c03da293e281d` en la imagen
`eljeque/rcfito-web:a04539a46a5f` y Sites 55, despliegue
`appgdep_6b20786585dc81919a395efab48a4c1a`, resultado `succeeded`.
Los 38 recursos de la imagen y del Worker coinciden exactamente. La página
adicional `50x.html` coincide con la imagen Nginx fijada. Transferencia verificada
por SHA-256 y etiqueta OCI; solo se recreó el frontend. Las APIs, PostgreSQL,
conector y proxy de Sites conservaron identidad, inicio y reinicios.

La revisión independiente y CI de esa fuente aprobaron: 411 regresiones,
58 pruebas nativas (27 del cliente), tipos/build, 49 SQL/130 HTTP, 27 del runtime
y comprobador HTTPS, 22 del túnel y 32 controles Docker. Se conservan las 71 HTTP
nativas y 37 Linux originales; las 22 nuevas prueban las dos cargas de 31 lecturas.
[CI nativa](https://github.com/Luiseaf12/rcfito/actions/runs/49416440550),
[CI aplicación Linux](https://github.com/Luiseaf12/rcfito/actions/runs/49416440461).

El dominio nuevo aprobó de nuevo 62 controles HTTPS y los 38 recursos del build.
Sites aprobó página/entrada nuevas, 37 recursos no HTML exactos, configuración
PostgreSQL y salud 200. No se atribuye un hash HTML completo de Sites a esta
comprobación; su transformación Cloudflare no se comparó en ese recibo.

Con la sesión personal iniciada por el Propietario, el navegador comprobó
recargas independientes de Grupos, Usuarios y Resumen: sesión y perfil de
administrador conservados, 19 menús, apariencia guardada y ausencia del fallo
de carga/permisos vacíos. Navegación y detalle de consulta funcionaron; a 400 px
el documento no presentó desbordamiento horizontal general. Consola sin avisos
ni errores. IA respondió desde la interfaz antes de la corrección y su estado
guardado se releyó intacto después.

Los conteos y huellas de las 33 tablas de negocio coinciden antes/después de
actualizar y comprobar el frontend. No se guardaron registros ni preferencias
durante el recorrido. No se cerró la sesión personal al terminar; logout,
refresh, lector y mutaciones se verificaron con fixtures PostgreSQL reales y
con los controles autenticados anteriores. Se conservan audiencia, R2 y
publicador de Sites; no se retiró esa publicación.

Recibos locales en `.artifacts/public-verification/`: `ui-before-fix.json`,
`ui-after-fix.json`, `client-fix-image.json`, `client-fix-linux-deployment.json`,
`client-fix-https.json`, `client-fix-sites.json` y `business-preserved.json`.
Las huellas de negocio permanecen en la subcarpeta privada; no contienen filas.
