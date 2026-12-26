// Makes a recording longer or shorter without changing its pitch.
// Uses Signalsmith Stretch (MIT license, see LICENSE.txt here).
#include "signalsmith-stretch.h"
#include <vector>
#include <cmath>

// in / out: left, right, left, right …; the numbers are per side
extern "C" void raku_stretch(const float *in, size_t in_n, float *out, size_t out_n, float rate) {
	signalsmith::stretch::SignalsmithStretch<float> s(1); // same seed every time: same result on every computer
	s.presetDefault(2, rate);
	// very short sounds get silence behind them: it needs something to look at
	double ratio = double(out_n) / double(in_n);
	size_t least = size_t(rate / 2), n = in_n + least, m = size_t(std::llround(n * ratio));
	std::vector<float> a[2], b[2];
	for (int c = 0; c < 2; ++c) {
		a[c].assign(n, 0.0f);
		b[c].assign(m, 0.0f);
		for (size_t i = 0; i < in_n; ++i) a[c][i] = in[i * 2 + c];
	}
	float *ap[2] = {a[0].data(), a[1].data()}, *bp[2] = {b[0].data(), b[1].data()};
	s.exact(ap, int(n), bp, int(m));
	for (size_t i = 0; i < out_n; ++i)
		for (int c = 0; c < 2; ++c) out[i * 2 + c] = i < m ? b[c][i] : 0.0f;
}
