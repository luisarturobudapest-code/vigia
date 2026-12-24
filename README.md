# Vigía

Convierte teléfonos viejos en cámaras de vigilancia para casa. Es una app web instalable (PWA) que funciona en Android y en iPhone, sin tienda de aplicaciones.

- **Panel** (tu móvil): ve hasta 10 cámaras en vivo, recibe avisos de movimiento, hace sonar la alarma en una cámara y guarda las grabaciones. Pueden abrirse dos paneles a la vez.
- **Cámara** (cada móvil viejo): transmite video (y sonido opcional), detecta movimiento, graba 10 s por evento y envía el clip al panel o lo guarda en el propio teléfono.
- Grabaciones y movimientos se borran solos a los 10 días.

## Cómo se usa

1. Abre la app en tu móvil y elige «Este teléfono es el panel».
2. En «Emparejar», escanea el QR con cada teléfono viejo, ponle nombre y pulsa «Iniciar cámara».
3. Instálala en la pantalla de inicio: Android (Chrome) menú ⋮ → «Instalar aplicación»; iPhone (Safari) Compartir → «Añadir a pantalla de inicio».

## Cómo funciona

El video va directo entre teléfonos por WebRTC. Para que se encuentren se usa el servidor público gratuito de PeerJS (solo intercambia los datos de conexión, no ve el video). No hay base de datos ni cuentas: todo se guarda en los teléfonos.

## Límites

- La cámara debe tener la app abierta en pantalla (puede ponerse en «Pantalla negra»). Si el sistema la cierra, deja de vigilar.
- Con el panel cerrado, los avisos llegan por Telegram si se configura en Ajustes. Los clips y avisos quedan en la cámara y se entregan al volver a abrir el panel (los 30 clips más recientes).
- Si una cámara se apaga del todo mientras el panel está cerrado, nadie avisa: el silencio no significa que todo vaya bien.
- No sustituye a un adulto cuidando a un niño.
- Detecta movimiento y volumen de sonido; no reconoce caras ni distingue un llanto de otro ruido.
- Fuera de la red de casa, algunas redes móviles bloquean la conexión directa; para esos casos hace falta un servidor TURN (siguiente fase).
- Requiere Android 7+ con Chrome actualizado o iPhone con iOS 14.5+.

## Desarrollo

Archivos estáticos, sin compilación. Para probar en local: `python3 -m http.server 8080` y abrir `http://localhost:8080`.
Con `?srv=host:puerto` se usa otro servidor PeerJS.
