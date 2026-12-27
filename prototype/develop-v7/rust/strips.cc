// A gain-map JPEG read and written a few rows at a time, for low.rs. Nothing here holds a whole picture except as JPEG bytes.
// Prototype: upright Display P3 photos only; `whole_*` is libultrahdr's own reader and writer, to compare against.
#include <ultrahdr_api.h>
#include <cstdio>
#include <jpeglib.h>
#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iterator>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>
namespace {
using Bytes = std::vector<uint8_t>;
[[noreturn]] void fail(const char* why) { std::fprintf(stderr, "%s\n", why); std::exit(1); }
void ok(uhdr_error_info_t e) { if (e.error_code != UHDR_CODEC_OK) fail(e.has_detail ? e.detail : "ultrahdr"); }
Bytes load(const char* path) { std::ifstream f(path, std::ios::binary); if (!f) fail(path); return Bytes(std::istreambuf_iterator<char>(f), {}); }
float dec(float v) { return v <= 0.04045f ? v / 12.92f : std::pow((v + 0.055f) / 1.055f, 2.4f); }
float enc(float v) { return v <= 0.0031308f ? 12.92f * v : 1.055f * std::pow(v, 1 / 2.4f) - 0.055f; }
struct Reader {
  jpeg_decompress_struct c{}; jpeg_error_mgr e{}; std::vector<uint8_t> row, next; int at = -1; int channels;
  Reader(const uint8_t* data, size_t size, bool colour) {
    c.err = jpeg_std_error(&e); jpeg_create_decompress(&c); jpeg_mem_src(&c, data, size); jpeg_read_header(&c, TRUE);
    c.out_color_space = colour || c.num_components == 3 ? JCS_RGB : JCS_GRAYSCALE; jpeg_start_decompress(&c); channels = c.output_components;
    row.resize(size_t(c.output_width) * channels); next = row;
  }
  ~Reader() { jpeg_destroy_decompress(&c); }
  void read(uint8_t* to) { JSAMPROW p = to; if (jpeg_read_scanlines(&c, &p, 1) != 1) fail("JPEG ended early"); }
  // Rows y and y + 1 (the last row twice at the end), only ever moving forward.
  void seek(int y) { while (at < y) { if (at < 0) { read(next.data()); } std::swap(row, next); ++at; if (at + 1 < int(c.output_height)) read(next.data()); else next = row; } }
};
struct Writer {
  jpeg_compress_struct c{}; jpeg_error_mgr e{}; unsigned char* data = nullptr; unsigned long size = 0;
  Writer(int w, int h, int quality) {
    c.err = jpeg_std_error(&e); jpeg_create_compress(&c); jpeg_mem_dest(&c, &data, &size); c.image_width = w; c.image_height = h; c.input_components = 3; c.in_color_space = JCS_RGB;
    jpeg_set_defaults(&c); jpeg_set_quality(&c, quality, TRUE); for (int i = 0; i < 3; ++i) c.comp_info[i].h_samp_factor = c.comp_info[i].v_samp_factor = 1; jpeg_start_compress(&c, TRUE);
  }
  ~Writer() { jpeg_destroy_compress(&c); std::free(data); }
  void write(uint8_t* row) { JSAMPROW p = row; jpeg_write_scanlines(&c, &p, 1); }
};
struct Source {
  Bytes base, map; uhdr_gainmap_metadata_t m{}; int w, h, mw, mh, y = 0; std::unique_ptr<Reader> photo, gains; float light[256], boost[3][256];
  void rewind() { photo.reset(); gains.reset(); photo = std::make_unique<Reader>(base.data(), base.size(), true); gains = std::make_unique<Reader>(map.data(), map.size(), false); y = 0; }
};
constexpr int SCALE = 1;  // the written gain map is full size: at half size, 1 % of highlight values were 0.17 stops out
constexpr float OFFSET = 1 / 64.0f;
struct Target {
  int w, h, mw, mh, y = 0; float headroom, stops; std::string path; Writer photo, gains; std::vector<double> sums; std::vector<uint8_t> line, gain; uint8_t table[4097]; float light[256];
  Target(const char* p, int w, int h, float headroom) : w(w), h(h), mw((w + SCALE - 1) / SCALE), mh((h + SCALE - 1) / SCALE), headroom(headroom), stops(std::log2(headroom)), path(p),
    photo(w, h, 95), gains(mw, mh, 95), sums(size_t(mw) * 7), line(size_t(w) * 3), gain(size_t(mw) * 3) {
    for (int i = 0; i <= 4096; ++i) table[i] = uint8_t(std::lround(255 * enc(i / 4096.0f))); for (int i = 0; i < 256; ++i) light[i] = dec(i / 255.0f); }
  void flush() { for (int x = 0; x < mw; ++x) { double* s = &sums[size_t(x) * 7]; for (int k = 0; k < 3; ++k) {
      const double g = std::log2((s[k] / s[6] + OFFSET) / (s[3 + k] / s[6] + OFFSET)) / (stops + 1) + 1 / (stops + 1); gain[x * 3 + k] = uint8_t(std::lround(255 * std::clamp(g, 0.0, 1.0))); } }
    gains.write(gain.data()); std::fill(sums.begin(), sums.end(), 0.0); }
};
std::unique_ptr<uhdr_codec_private_t, decltype(&uhdr_release_decoder)> probe(Bytes& file) {
  std::unique_ptr<uhdr_codec_private_t, decltype(&uhdr_release_decoder)> d(uhdr_create_decoder(), uhdr_release_decoder);
  uhdr_compressed_image_t in{file.data(), file.size(), file.size(), UHDR_CG_UNSPECIFIED, UHDR_CT_UNSPECIFIED, UHDR_CR_UNSPECIFIED}; ok(uhdr_dec_set_image(d.get(), &in)); return d;
}
void save(uhdr_codec_private_t* e, const char* path) { auto* out = uhdr_get_encoded_stream(e); std::ofstream f(path, std::ios::binary); f.write(static_cast<char*>(out->data), std::streamsize(out->data_sz)); if (!f) fail("write"); }
}
extern "C" {
Source* source_open(const char* path, int* w, int* h, float* headroom) {
  auto file = load(path); auto d = probe(file); ok(uhdr_dec_probe(d.get())); auto s = std::make_unique<Source>();
  auto copy = [](uhdr_mem_block_t* b) { if (!b) fail("no gain map"); auto* p = static_cast<uint8_t*>(b->data); return Bytes(p, p + b->data_sz); };
  s->base = copy(uhdr_dec_get_base_image(d.get())); s->map = copy(uhdr_dec_get_gainmap_image(d.get())); s->m = *uhdr_dec_get_gainmap_metadata(d.get());
  *w = s->w = uhdr_dec_get_image_width(d.get()); *h = s->h = uhdr_dec_get_image_height(d.get()); s->mw = uhdr_dec_get_gainmap_width(d.get()); s->mh = uhdr_dec_get_gainmap_height(d.get());
  *headroom = s->m.hdr_capacity_max; for (int i = 0; i < 256; ++i) { s->light[i] = dec(i / 255.0f);
    for (int k = 0; k < 3; ++k) { const float lo = std::log2(s->m.min_content_boost[k]), hi = std::log2(s->m.max_content_boost[k]); s->boost[k][i] = lo + (hi - lo) * std::pow(i / 255.0f, 1 / s->m.gamma[k]); } }
  s->rewind(); return s.release();
}
void source_rewind(Source* s) { s->rewind(); }
void source_rows(Source* s, float* out, int rows) {
  const float sx = float(s->mw) / s->w, sy = float(s->mh) / s->h; std::vector<uint8_t> line(size_t(s->w) * 3);
  for (int n = 0; n < rows; ++n, ++s->y) { s->photo->read(line.data()); const float v = s->y * sy; const int my = std::min(int(v), s->mh - 1); s->gains->seek(my); const float fy = v - my; const int ch = s->gains->channels;
    for (int x = 0; x < s->w; ++x) { const float u = x * sx; const int a = std::min(int(u), s->mw - 1), b = std::min(a + 1, s->mw - 1); const float fx = u - a;
      for (int k = 0; k < 3; ++k) { const int c = ch == 3 ? k : 0; const float* t = s->boost[k]; const uint8_t *p = s->gains->row.data(), *q = s->gains->next.data();
        const float g = (t[p[a * ch + c]] * (1 - fx) + t[p[b * ch + c]] * fx) * (1 - fy) + (t[q[a * ch + c]] * (1 - fx) + t[q[b * ch + c]] * fx) * fy;
        *out++ = (s->light[line[x * 3 + k]] + s->m.offset_sdr[k]) * std::exp2(g) - s->m.offset_hdr[k]; } } }
}
void source_close(Source* s) { delete s; }
Target* target_open(const char* path, int w, int h, float headroom) { return new Target(path, w, h, headroom); }
void target_rows(Target* t, const float* in, int rows) {
  const float white = 1 / (t->headroom * t->headroom);
  for (int n = 0; n < rows; ++n, in += size_t(t->w) * 3) {
    for (int x = 0; x < t->w; ++x) { const float* p = in + x * 3; const float m = std::max({p[0], p[1], p[2], 0.0f}); const float scale = (1 + m * white) / (1 + m); double* s = &t->sums[size_t(x / SCALE) * 7]; s[6] += 1;
      for (int k = 0; k < 3; ++k) { const float v = std::max(p[k], 0.0f); const uint8_t b = t->table[int(std::min(v * scale, 1.0f) * 4096 + 0.5f)]; t->line[x * 3 + k] = b; s[k] += v; s[3 + k] += t->light[b]; } }
    t->photo.write(t->line.data()); if (++t->y % SCALE == 0 || t->y == t->h) t->flush(); }
}
void target_close(Target* t) {
  jpeg_finish_compress(&t->photo.c); jpeg_finish_compress(&t->gains.c);
  std::unique_ptr<uhdr_codec_private_t, decltype(&uhdr_release_encoder)> e(uhdr_create_encoder(), uhdr_release_encoder);
  uhdr_compressed_image_t base{t->photo.data, t->photo.size, t->photo.size, UHDR_CG_DISPLAY_P3, UHDR_CT_SRGB, UHDR_CR_FULL_RANGE}, map{t->gains.data, t->gains.size, t->gains.size, UHDR_CG_UNSPECIFIED, UHDR_CT_UNSPECIFIED, UHDR_CR_UNSPECIFIED};
  uhdr_gainmap_metadata_t m{}; for (int k = 0; k < 3; ++k) { m.max_content_boost[k] = t->headroom; m.min_content_boost[k] = 0.5f; m.gamma[k] = 1; m.offset_sdr[k] = m.offset_hdr[k] = OFFSET; }
  m.hdr_capacity_min = 1; m.hdr_capacity_max = t->headroom; m.use_base_cg = 1;
  ok(uhdr_enc_set_compressed_image(e.get(), &base, UHDR_BASE_IMG)); ok(uhdr_enc_set_gainmap_image(e.get(), &map, &m)); ok(uhdr_encode(e.get())); save(e.get(), t->path.c_str()); delete t;
}
void whole_read(const char* path, float* rgb, int w, int h) {
  auto file = load(path); auto d = probe(file); ok(uhdr_dec_set_out_img_format(d.get(), UHDR_IMG_FMT_64bppRGBAHalfFloat)); ok(uhdr_dec_set_out_color_transfer(d.get(), UHDR_CT_LINEAR)); ok(uhdr_decode(d.get()));
  auto* i = uhdr_get_decoded_image(d.get()); if (int(i->w) != w || int(i->h) != h) fail("size"); auto* px = static_cast<__fp16*>(i->planes[0]);
  for (int y = 0; y < h; ++y) for (int x = 0; x < w; ++x) for (int k = 0; k < 3; ++k) rgb[(size_t(y) * w + x) * 3 + k] = px[(size_t(y) * i->stride[0] + x) * 4 + k];
}
void whole_write(const char* path, const float* rgb, int w, int h) {
  std::vector<__fp16> px(size_t(w) * h * 4, 1); for (size_t i = 0; i < size_t(w) * h; ++i) for (int k = 0; k < 3; ++k) px[i * 4 + k] = std::max(rgb[i * 3 + k], 0.0f);
  std::unique_ptr<uhdr_codec_private_t, decltype(&uhdr_release_encoder)> e(uhdr_create_encoder(), uhdr_release_encoder);
  uhdr_raw_image_t i{UHDR_IMG_FMT_64bppRGBAHalfFloat, UHDR_CG_DISPLAY_P3, UHDR_CT_LINEAR, UHDR_CR_FULL_RANGE, unsigned(w), unsigned(h), {px.data(), nullptr, nullptr}, {unsigned(w), 0, 0}};
  ok(uhdr_enc_set_raw_image(e.get(), &i, UHDR_HDR_IMG)); ok(uhdr_encode(e.get())); save(e.get(), path);
}
}
