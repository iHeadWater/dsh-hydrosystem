// @ts-check
import { join } from 'node:path'
import { CAMELS_CH_LAYOUT } from './layouts.js'

const expected = 331
const glacier = 'static_attributes/CAMELS_CH_glacier_attributes.csv'
const attributes = [
  'climate_attributes_obs', 'geology_attributes', 'glacier_attributes',
  'humaninfluence_attributes', 'hydrogeology_attributes', 'hydrology_attributes_obs',
  'landcover_attributes', 'soil_attributes', 'topographic_attributes',
].map((name) => 'static_attributes/CAMELS_CH_' + name + '.csv')
const boundaries = ['shp', 'shx', 'dbf', 'prj'].map((ext) => 'catchment_delineations/CAMELS_CH_catchments.' + ext)
const seriesDir = 'timeseries/observation_based'

async function isDataFile(io, path) {
  try {
    const info = await io.fs.stat(path)
    return info?.isFile === true && info.size > 0
  } catch {
    return false
  }
}

/** Check the extracted CAMELS-CH observation release without constructing an upstream reader. */
export async function inspectCamelsCh(io, uri) {
  const base = join(uri, ...CAMELS_CH_LAYOUT)
  const files = await Promise.all(attributes.map((path) => isDataFile(io, join(base, path))))
  const requiredMissing = attributes.filter((_, index) => !files[index])
  let ids = []
  if (files[attributes.indexOf(glacier)]) {
    try {
      const lines = (await io.fs.readFile(join(base, glacier), 'utf8')).split(/\r?\n/).filter((line) => line.trim() && !line.startsWith('#'))
      if (lines[0]?.replace(/^\uFEFF/, '').split(',')[0] === 'gauge_id') {
        ids = [...new Set(lines.slice(1).map((line) => line.split(',')[0].trim()).filter((id) => /^\d+$/.test(id)))].sort()
      }
    } catch {
      // The release inventory below records an unreadable or empty gauge list.
    }
    if (ids.length !== expected) requiredMissing.push(`${glacier} · 流域清单 ${ids.length}/${expected}`)
  }
  if (!ids.length) requiredMissing.push(seriesDir + '/')
  const paths = ids.map((id) => `${seriesDir}/CAMELS_CH_obs_based_${id}.csv`)
  const series = await Promise.all(paths.map((path) => isDataFile(io, join(base, path))))
  requiredMissing.push(...paths.filter((_, index) => !series[index]))
  const shapes = await Promise.all(boundaries.map((path) => isDataFile(io, join(base, path))))
  const missing = [...requiredMissing, ...boundaries.filter((_, index) => !shapes[index])]
    .map((path) => CAMELS_CH_LAYOUT.join('/') + '/' + path)
  return {
    base, ids, requiredMissing: missing.slice(0, requiredMissing.length),
    integrity: {
      status: missing.length ? 'incomplete' : 'complete',
      scope: 'camels-ch-observations', expected, present: series.filter(Boolean).length,
      missing, missingCount: missing.length,
    },
  }
}
