FROM node:20-slim

# OpenSSL requerido por Prisma Client en Linux + libjemalloc2 para devolver memoria nativa al SO (evita pico de 500MB RSS en Render)
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates libjemalloc2 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production
ENV MALLOC_ARENA_MAX=2
ENV MALLOC_CONF="background_thread:true,dirty_decay_ms:1000,muzzy_decay_ms:1000"
ENV NODE_OPTIONS="--max-old-space-size=256"

# Instalar dependencias de producción
COPY package*.json ./
RUN npm ci --omit=dev

# Copiar esquema Prisma y generar cliente
COPY prisma ./prisma
RUN npx prisma generate

# Copiar código fuente
COPY src ./src

# Crear directorios de trabajo necesarios
RUN mkdir -p /app/data /app/temp_video_cache /app/src/public/uploads

EXPOSE 5000

CMD ["sh", "-c", "JEMALLOC=$(find /usr/lib -name 'libjemalloc.so.2' 2>/dev/null | head -n 1); if [ -n \"$JEMALLOC\" ]; then export LD_PRELOAD=\"$JEMALLOC\"; fi; exec node --max-old-space-size=256 src/index.js"]
