FROM node:24.22.1-bookworm

# fonts-liberation: CI's Ubuntu runner resolves Arial to Liberation Sans; without it
# Chromium falls back to DejaVu Sans and the Chart.js comparison shifts by a few pixels.

RUN apt-get update \
	&& apt-get install -y --no-install-recommends build-essential chromium ffmpeg fonts-liberation git python3 rsync \
	&& rm -rf /var/lib/apt/lists/*
RUN npm install --global --force yarn@1.22.19

ENV CYPRESS_INSTALL_BINARY=0 \
	REGRESSION_CHROMIUM=/usr/bin/chromium \
	REGRESSION_PG_PORT=54312 \
	REGRESSION_PG_USER=postgres \
	REGRESSION_REDIS_PORT=56312

WORKDIR /work
