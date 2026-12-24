
import { Hono } from "hono";
import { createApp } from "../api-core";
import http from 'http'
import { getRequestListener } from "@hono/node-server";
import { AppConfig } from '../api-core/utils/app-config';
import { LRUCache } from "lru-cache/raw";
import { AppCache } from "../api-core/utils/app-cache";
import { AppConfigOptions, CacheWarp } from "../api-core/types/app";
import { AppHeaders } from "../api-core/shared/headers";

const lru = new LRUCache<string, CacheWarp>({
    max: 200
})
const lruCacheLayer = AppCache.createLayer({
    layerType: "any",
    layerName: "lru",
    getter: (_ctx, key) => {
        const cacheWarp = lru.get(key)
        if (cacheWarp) { return cacheWarp }
    },
    setter: (_ctx, key, data) => {
        lru.set(key, data, {
            ttl: Math.floor(data.cacheTtl * 1000)
        })
    },
    deleter: (_ctx, key) => {
        lru.delete(key)
    }
})

export async function startServer(port: number = 8080) {
    const config = new AppConfig<AppConfigOptions>({
        ENABLE_RESPONSE_CACHING: true,
        ENABLE_CACHE_LAYER_SYNC: true,
        ENABLE_COOKIE_WEB_CACHE: true,
        ENABLE_CACHE_DATA_VALIDATION: true,
        ENABLE_CUSTOM_COOKIES: false,
        VIDEO_CDN_ALLOCATION: "*,*,cos",
        SERVER_VERSION: "8.5.5-261222-us-west",
        CACHE_DATA_VERSION: 7,
    })

    const app: Hono = createApp(
        {
            config: config,
            appCacheLayerFactory: () => [lruCacheLayer],
            fetchFactory: () => fetch,
            middlewares: [
                async (ctx, next) => {
                    const requestStart = Date.now()
                    await next()
                    const requestEnd = Date.now()
                    const duration = Math.max(0, requestEnd - requestStart)
                    const serverVersion = ctx.config.SERVER_VERSION
                    const cacheVersion = ctx.config.CACHE_DATA_VERSION
                    const serverStatusHash = ctx.config.SERVER_STATUS_HASH
                    ctx.header(AppHeaders.SERVER_VERSION, String(serverVersion))
                    ctx.header(AppHeaders.CACHE_VERSION, String(cacheVersion))
                    ctx.header(AppHeaders.SERVER_STATUS_HASH, String(serverStatusHash))
                    ctx.header(AppHeaders.REQUEST_DURATION, String(duration))
                }
            ]
        }
    )
    const listener = getRequestListener(app.fetch);
    const server = http.createServer(listener);
    server.listen(port, () => {
        console.log(`HTTP server on ${port}`);
    })
    server.on('close', () => lru.clear())
    return server
}
