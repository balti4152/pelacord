# PelaCord para Android

App liviana, aparte de la de escritorio: chat de texto, llamada de voz (micrófono, silenciar,
ensordecer, altavoz) y ver transmisiones de pantalla con su sonido aparte. Kotlin + Jetpack
Compose; la llamada usa libwebrtc de Google (el mismo motor que la PC).

Entra con la misma cuenta del servidor que la PC. El celular se presenta en la malla como
`<cuenta>~<dispositivo>`, así convive con la sesión de la PC y en la llamada aparece como
"nombre 2" (ver `src/lib/devices.ts` en el escritorio).

## Compilar

Hace falta el SDK de Android (`local.properties` con `sdk.dir=...`) y JDK 17 o más nuevo.

    ./gradlew assembleRelease

La APK queda en `app/build/outputs/apk/release/`. Se firma con `keystore.properties` +
`pelacord-release.jks` (fuera de git; sin ellos se firma con la clave de debug). Guardá esa
clave: las actualizaciones tienen que ir firmadas con la misma.

Opciones:

- `-PcloudWrites=false`: no guarda los mensajes propios en Firestore (para pruebas).
- `-PserverUrl=http://127.0.0.1:7788`: usa un servidor local (con `adb reverse tcp:7788 tcp:7788`).

## Piezas

- `Net.kt`: cuentas y TURN del servidor; Firestore por REST (canales y mensajes).
- `Mesh.kt`: WebSocket a `/mesh` (mismo protocolo que `electron/main.cjs`).
- `Pela.kt`: estado, presencia, log de mensajes y comandos.
- `Voice.kt`: malla WebRTC con perfect negotiation, port de `VoiceMesh` (`src/lib/media.ts`).
- `Ui.kt`: pantallas.
- `CallService.kt`: servicio en primer plano para que la llamada siga con la pantalla apagada.
