# 🌷 Jardín de Cuidado — Recuperación de Mamá

Aplicación web instalable (**PWA para Android**) en tiempo real pensada para acompañar la recuperación en casa tras una cirugía de vesícula (*colecistectomía*), conectando el celular de **Mamá**, el tuyo y el de **su esposo**.

## ✨ Funciones principales

1. **🔔 Botón de aviso tipo llamada con vibración**
   - Mamá elige el dispositivo registrado (tú, su esposo o **¡a todos!**), toca un motivo rápido opcional y presiona el botón grande.
   - El celular del cuidador recibe **alerta pantalla completa con timbre continuo y vibración Android**, más **notificación Push de alta prioridad** incluso con la pantalla apagada.
   - Al responder *"¡Ya voy en camino!"*, la pantalla de Mamá cambia a verde confirmando quién viene y su mensaje.
   - Incluye **respaldo de llamada telefónica normal (`tel:`)** y **Modo Guardia**.
2. **💊 Control compartido de medicamentos**
   - Horarios diarios con botón grande *"✅ Ya la tomé"* sincronizado en los 3 celulares, indicando hora y quién marcó la toma para evitar dosis duplicadas.
3. **🩺 Registro de síntomas post-vesícula**
   - Escala visual de dolor (0–10), síntomas frecuentes tras cirugía de vesícula, temperatura, heridas y tolerancia a alimentos.
   - Detector automático de **señales de alerta médica** con llamada rápida al cirujano y botón **"Resumen para el doctor"** listo para WhatsApp.

---

## ☁️ Despliegue en Vercel (2 minutos, gratis y con HTTPS para Android Push)

1. Importa este repositorio en [Vercel](https://vercel.com/new) y haz clic en **Deploy** (ya incluye `vercel.json` y `api/index.js` listos).
2. Para que los medicamentos, síntomas, dispositivos y llaves **Web Push** se guarden permanentemente entre sesiones:
   - Dentro de tu proyecto en Vercel, ve a la pestaña **Storage → Create Database → Upstash Redis** (plan gratuito) y conéctala al proyecto.
   - Haz un **Redeploy** rápido (automáticamente leerá `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` o `KV_REST_API_*`).
3. Abre tu enlace `https://tu-app.vercel.app` en **Chrome** en los 3 celulares Android:
   - Toca **"Instalar"** (o menú de Chrome → *Añadir a pantalla de inicio*).
   - Selecciona el perfil de cada teléfono (*Celular de Mamá*, *Mi celular*, *Celular de Esposo*).
   - En la pestaña **Familia**, toca **"🔔 Activar notificaciones Push"** y **"🎵 Probar timbre y vibración"**.

## 💻 Ejecución local

```bash
npm install
npm start
```

Abre `http://localhost:3456`.
