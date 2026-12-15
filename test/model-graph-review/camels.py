"""Use local CAMELS forcing and the same-period published PET, both read-only."""
import argparse
import json

import numpy as np

from numerical import ROOT, TYPICAL, external_model, dispatch, metrics, native_model, unwrap


def check(forcing_path, output_path):
    met = np.loadtxt(forcing_path, skiprows=4, usecols=(0, 1, 2, 5))
    pet = np.loadtxt(output_path, skiprows=1, usecols=(0, 1, 2, 5, 8))
    to_dates = lambda rows: np.array([f'{int(y):04}-{int(m):02}-{int(d):02}' for y, m, d in rows[:, :3]],
                                     dtype='datetime64[D]')
    dates, met_idx, pet_idx = np.intersect1d(to_dates(met), to_dates(pet), return_indices=True)
    take = (dates >= np.datetime64('1989-10-01')) & (dates < np.datetime64('1999-10-01'))
    dates = dates[take]
    rain = met[met_idx[take], 3]
    supplied_rain, evap = pet[pet_idx[take], 3:].T
    assert np.all(np.abs(rain - supplied_rain) < .006), 'Rainfall differs between CAMELS files'
    assert np.all(np.diff(dates) == np.timedelta64(1, 'D'))
    assert np.isfinite(rain).all() and np.isfinite(evap).all() and min(rain.min(), evap.min()) >= 0
    drives = {'precipitation': rain, 'potential_evapotranspiration': evap}
    results = {'start': str(dates[0]), 'end': str(dates[-1]), 'days': len(dates), 'warmup': 365, 'models': {}}
    for model, params in TYPICAL.items():
        original, _, _ = native_model(model)
        request = {'model': model}
        if model == 'two-store':
            request = {'bundle': external_model.prepare([{'name': 'two_store_daily.py',
                'text': (ROOT / 'examples/model-onboarding/two_store_daily.py').read_text()}])}
        bundle, _, _ = unwrap(dispatch({'action': 'build', **request}, None)['files'])
        reference, _ = original(drives, params, 365)
        calculated = external_model.ExternalModel(bundle).run(rain, evap, 100, params, 365)
        compare = {part: vars(metrics(reference[a:b], calculated[a:b], a))
                   for part, a, b in [('all', 0, len(dates)), ('warmup', 0, 365), ('scored', 365, len(dates))]}
        results['models'][model] = compare
        assert all(item['pass_strict'] for item in compare.values()), compare
    return results


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('daymet_forcing')
    parser.add_argument('daymet_model_output')
    args = parser.parse_args()
    print(json.dumps(check(args.daymet_forcing, args.daymet_model_output), indent=2))
