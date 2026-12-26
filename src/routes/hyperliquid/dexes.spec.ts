import { describe, expect, it } from 'bun:test';
import { generateSpecs } from 'hono-openapi';
import { hyperliquidDexIdSchema } from '../../types/zod.js';
import route from './dexes.js';

describe('Hyperliquid DEX names', () => {
    it('does not limit the live list to known names', async () => {
        const spec = JSON.parse(JSON.stringify(await generateSpecs(route)));
        const { dex } =
            spec.paths['/'].get.responses['200'].content['application/json'].schema.properties.data.items.properties;

        expect(dex.type).toBe('string');
        expect(dex.enum).toBeUndefined();
    });

    it.each(['io', 'mkts'])('accepts %s as a filter', (dex) => {
        expect(hyperliquidDexIdSchema.safeParse(dex).success).toBe(true);
    });
});
