/**
 * biliparser-api node
 */
import { Hono } from "hono";
import { createApp } from "../api-core";
import http from 'http'
import { getRequestListener } from "@hono/node-server";
import { AppConfig } from '../api-core/utils/app-config';
import { LRUCache } from "lru-cache/raw";
import { AppCache } from "../api-core/utils/app-cache";
import { AppConfigOptions, AppContext, CacheWarp } from "../api-core/types/app";
import { AppHeaders } from "../api-core/shared/headers";

enum CustomHeader {
    CF_COLO = "Cf-Colo"
}

export async function startServer(port: number = 8080) {

    const lruCache = new LRUCache<string, CacheWarp>({
        max: 200
    })

    const createCacheLayer = (_ctx: AppContext) => {
        const lruCacheLayer = AppCache.createLayer({
            layerType: "any",
            layerName: "lru",
            getter: (_ctx, key) => {
                const cacheWarp = lruCache.get(key)
                if (cacheWarp) { return cacheWarp }
            },
            setter: (_ctx, key, data) => {
                lruCache.set(key, data, {
                    ttl: Math.floor(data.cacheTtl * 1000)
                })
            },
            deleter: (_ctx, key) => {
                lruCache.delete(key)
            }
        })
        return [lruCacheLayer]
    }

    const config = new AppConfig<AppConfigOptions>({
        ENABLE_RESPONSE_CACHING: true,
        ENABLE_CACHE_LAYER_SYNC: true,
        ENABLE_COOKIE_WEB_CACHE: true,
        ENABLE_CACHE_DATA_VALIDATION: true,
        ENABLE_CUSTOM_COOKIES: false,
        VIDEO_CDN_ALLOCATION: "*,cn,cos;*,*,cosov",
        SERVER_VERSION: "8.5.5-261222-node",
        CACHE_DATA_VERSION: 7,
    })

    const app: Hono = createApp(
        {
            config: config,
            appCacheLayerFactory: createCacheLayer,
            fetchFactory: () => fetch,
            middlewares: [
                async (ctx, next) => {
                    const requestStart = Date.now()
                    const req = ctx.req
                    const cfRay = req.header("cf-ray")
                    const cfIpCountry = req.header("cf-ipcountry")
                    if (cfIpCountry && cfRay) {
                        const cfColo = cfRay.split("-")[1]
                        if (cfColo) {
                            ctx.header(CustomHeader.CF_COLO, cfColo.toUpperCase())
                        }
                        ctx.appLocation = {
                            colo: cfColo,
                            continent: undefined,
                            country: cfIpCountry.toLowerCase(),
                            asn: undefined,
                            city: undefined
                        }
                    }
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
    server.on('close', () => lruCache.clear())
    return server
}
