# 🌷 Jardín de Cuidado — Recuperación de Mamá

Aplicación web instalable (**PWA para Android**) en tiempo real pensada para acompañar la recuperación en casa tras una cirugía de vesícula (*colecistectomía*), conectando el celular de **Mamá**, el tuyo y el de **su esposo**.

## ✨ Funciones principales

1. **🔔 Botón de aviso tipo llamada con vibración**
   - Mamá elige el dispositivo registrado (tú, su esposo o **¡a todos!**), toca un motivo rápido opcional y presiona el botón grande.
   - El celular del cuidador recibe **alerta pantalla completa con timbre continuo y vibración Android** al instante (WebSockets), más **notificación Push de alta prioridad** incluso con la pantalla apagada.
   - Al responder *"¡Ya voy en camino!"*, la pantalla de Mamá cambia a verde confirmando quién viene y su mensaje.
   - Incluye **respaldo de llamada telefónica normal (`tel:`)** y **Modo Guardia**.
2. **💊 Control compartido de medicamentos + recordatorios 24/7**
   - Horarios diarios con botón grande *"✅ Ya la tomé"* sincronizado al instante en los 3 celulares, indicando hora y quién marcó la toma para evitar dosis duplicadas.
   - Recordatorios Push automáticos a la hora exacta de cada toma (corriendo en Railway).
3. **🩺 Registro de síntomas post-vesícula**
   - Escala visual de dolor (0–10), síntomas frecuentes tras cirugía de vesícula, temperatura, heridas y tolerancia a alimentos.
   - Detector automático de **señales de alerta médica** con llamada rápida al cirujano y botón **"Copiar resumen"** / **"WhatsApp al doctor"** con adherencia de tomas e hidratación del día.
4. **💧 Seguimiento diario de hidratación**
   - Contador táctil de vasos de agua o té tibio sincronizado en tiempo real entre todos los celulares e incluido en el resumen clínico para el cirujano.

---

## 🚂 Despliegue recomendado en Railway (WebSockets + Recordatorios 24/7)

1. Entra a [Railway](https://railway.com/new) → **Deploy from GitHub repo** → selecciona **`cuidando-a-mama`** (ya incluye `railway.json` listo).
2. En tu servicio de Railway:
   - **Dominio HTTPS:** ve a **Settings → Networking → Generate Domain** para obtener tu enlace `https://...up.railway.app`.
   - **Almacenamiento permanente (Volume):** presiona **Ctrl+K** (o botón **+ Create → Volume**), móntalo en **`/data`** y conéctalo al servicio. La app detecta `RAILWAY_VOLUME_MOUNT_PATH` automáticamente y guarda ahí medicinas, síntomas, dispositivos y llaves Push.
   - **Variables de entorno recomendadas:** ve a **Variables** y agrega:
     - `TZ` = `America/Guatemala` *(o tu zona horaria local, ej. `America/Mexico_City`, `America/Bogota`, `America/Lima`, etc. para recordatorios exactos)*.
     - `FAMILY_PIN` = `2026` *(código privado familiar que protege datos médicos, síntomas, medicamentos y alarmas en la web pública; opcional en uso local)*.
   - **Nota sobre Railway vs. Vercel:** los **recordatorios automáticos 24/7** y la sincronización instantánea por **WebSockets** corren en **Railway / servidor Node persistente**. En Vercel la app funciona en modo *polling* sin cron local de recordatorios.
3. Abre tu enlace `https://...up.railway.app` en **Chrome** en los 3 celulares Android:
   - Toca **"Instalar"** (o menú de Chrome → *Añadir a pantalla de inicio*).
   - Selecciona el perfil de cada teléfono (*Celular de Mamá*, *Mi celular*, *Celular de Esposo*).
   - En la pestaña **Familia**, toca **"🔔 Activar notificaciones Push"** y **"🎵 Probar timbre y vibración"**.

---

## 💻 Ejecución local

```bash
npm install
npm start
```

Abre `http://localhost:3456`.
