"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ConflictResolver = void 0;
/**
 * ConflictResolver - Resolución de conflictos de sincronización
 *
 * Estrategia: Last-Write-Wins (LWW) por fecha de actualización, con el
 * dispositivo como desempate.
 */
class ConflictResolver {
    localWins(local, remote) {
        const localTime = new Date(local.updatedAt || local.createdAt).getTime();
        const remoteTime = new Date(remote.updatedAt || remote.createdAt).getTime();
        if (localTime !== remoteTime)
            return localTime > remoteTime;
        return String(local.deviceId) < String(remote.deviceId);
    }
}
exports.ConflictResolver = ConflictResolver;
