FROM node:20-slim

# OpenSSL requerido por Prisma Client en Linux
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=384"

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

CMD ["node", "--max-old-space-size=384", "src/index.js"]
