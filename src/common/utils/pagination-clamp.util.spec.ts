import { clampPaginationInUrl, MAX_QUERY_LIMIT } from './pagination-clamp.util';

describe('clampPaginationInUrl', () => {
  it('returns the identical string when nothing needs changing', () => {
    const u = '/v1/categories?page=2&limit=20&search=a';
    expect(clampPaginationInUrl(u)).toBe(u);
    expect(clampPaginationInUrl('/v1/health')).toBe('/v1/health');
  });
  it('caps an oversized limit', () => {
    expect(clampPaginationInUrl('/v1/categories?limit=100000000')).toBe(
      `/v1/categories?limit=${MAX_QUERY_LIMIT}`,
    );
  });
  it('keeps limits the admin UI really uses (<= 1000)', () => {
    const u = '/v1/inventory?page=1&limit=1000';
    expect(clampPaginationInUrl(u)).toBe(u);
  });
  it('raises zero/negative limit and page to 1', () => {
    expect(clampPaginationInUrl('/v1/x?limit=-5&page=0')).toBe('/v1/x?limit=1&page=1');
  });
  it('leaves non-integers to the existing ParseIntPipe (400)', () => {
    const u = '/v1/x?limit=abc&page=1.5';
    expect(clampPaginationInUrl(u)).toBe(u);
  });
  it('preserves other params and the fragment', () => {
    expect(clampPaginationInUrl('/v1/x?a=1&limit=99999&b=two#top')).toBe(
      `/v1/x?a=1&limit=${MAX_QUERY_LIMIT}&b=two#top`,
    );
  });
});
