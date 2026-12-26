// Runs on a phone with no app: app_process loads the dex (see android/run.sh). The web's shaders, unchanged, through OpenGL ES 3.
import android.opengl.*;
import java.io.*;
import java.nio.*;
import java.nio.file.*;
import java.util.*;

public class Bench {
    static String dir;
    static final Map<String, Integer> programs = new HashMap<>();
    record Tex(int id, int w, int h, int target) {}
    static FloatBuffer floats(String name) throws IOException { byte[] b = Files.readAllBytes(Paths.get(dir, name)); ByteBuffer d = ByteBuffer.allocateDirect(b.length).order(ByteOrder.nativeOrder()); d.put(b).flip(); return d.asFloatBuffer(); }
    static String text(String name) throws IOException { return new String(Files.readAllBytes(Paths.get(dir, name))); }
    static int shader(int type, String source) { int s = GLES30.glCreateShader(type); GLES30.glShaderSource(s, source); GLES30.glCompileShader(s); int[] ok = new int[1]; GLES30.glGetShaderiv(s, GLES30.GL_COMPILE_STATUS, ok, 0); if (ok[0] == 0) throw new RuntimeException(GLES30.glGetShaderInfoLog(s)); return s; }
    static Tex texture(int w, int h, int internal, int format, Buffer data, boolean draw) {
        int[] t = new int[1], f = new int[1]; GLES30.glGenTextures(1, t, 0); GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, t[0]); GLES30.glPixelStorei(GLES30.GL_UNPACK_ALIGNMENT, 1);
        GLES30.glTexImage2D(GLES30.GL_TEXTURE_2D, 0, internal, w, h, 0, format, GLES30.GL_FLOAT, data);
        for (int k : new int[] {GLES30.GL_TEXTURE_MIN_FILTER, GLES30.GL_TEXTURE_MAG_FILTER}) GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, k, GLES30.GL_NEAREST);
        if (draw) { GLES30.glGenFramebuffers(1, f, 0); GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, f[0]); GLES30.glFramebufferTexture2D(GLES30.GL_FRAMEBUFFER, GLES30.GL_COLOR_ATTACHMENT0, GLES30.GL_TEXTURE_2D, t[0], 0);
            if (GLES30.glCheckFramebufferStatus(GLES30.GL_FRAMEBUFFER) != GLES30.GL_FRAMEBUFFER_COMPLETE) throw new RuntimeException("no float targets"); }
        return new Tex(t[0], w, h, f[0]);
    }
    static int at(String p, String name) { return GLES30.glGetUniformLocation(programs.get(p), name); }
    static void bind(String p, Tex to, Object... textures) { GLES30.glUseProgram(programs.get(p)); GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, to.target); GLES30.glViewport(0, 0, to.w, to.h);
        for (int i = 0; i < textures.length; i += 2) { GLES30.glActiveTexture(GLES30.GL_TEXTURE0 + i / 2); GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, ((Tex) textures[i + 1]).id); GLES30.glUniform1i(at(p, (String) textures[i]), i / 2); } }
    static void draw() { GLES30.glDrawArrays(GLES30.GL_TRIANGLES, 0, 3); }
    static void box(Tex from, Tex via, Tex to) { bind("box", via, "src", from); GLES30.glUniform2i(at("box", "dir"), 1, 0); draw(); bind("box", to, "src", via); GLES30.glUniform2i(at("box", "dir"), 0, 1); draw(); }
    static void frame(float ev, boolean hdr, Tex photo, Tex grid, Tex mask, Tex lut, Tex[] s, Tex out) {
        bind("luma", s[0], "grid", grid); GLES30.glUniform1f(at("luma", "ev"), ev); draw();
        bind("glow", s[1], "src", s[0]); GLES30.glUniform2i(at("glow", "dir"), 1, 0); GLES30.glUniform1i(at("glow", "channel"), 2); draw();
        bind("glow", s[3], "src", s[1]); GLES30.glUniform2i(at("glow", "dir"), 0, 1); GLES30.glUniform1i(at("glow", "channel"), 0); draw();
        box(s[0], s[1], s[2]); bind("coef", s[0], "src", s[2]); draw(); box(s[0], s[1], s[2]);
        bind("final", out, "photo", photo, "base", s[2], "glow", s[3], "mask", mask, "lut", lut); GLES30.glUniform2f(at("final", "size"), out.w, out.h);
        GLES30.glUniform1f(at("final", "ev"), ev); GLES30.glUniform1f(at("final", "tone"), 0.6f); GLES30.glUniform1f(at("final", "amount"), 0.8f); GLES30.glUniform1f(at("final", "halation"), 0.35f); GLES30.glUniform1i(at("final", "hdr"), hdr ? 1 : 0); draw();
    }
    public static void main(String[] args) throws Exception {
        dir = args[0];
        EGLDisplay d = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY); int[] v = new int[2], n = new int[1]; EGLConfig[] c = new EGLConfig[1]; int[] none = {EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE};
        boolean ok = EGL14.eglInitialize(d, v, 0, v, 1) && EGL14.eglChooseConfig(d, new int[] {EGL14.EGL_RENDERABLE_TYPE, 0x40, EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT, EGL14.EGL_NONE}, 0, c, 0, 1, n, 0);
        EGLContext x = ok ? EGL14.eglCreateContext(d, c[0], EGL14.EGL_NO_CONTEXT, new int[] {EGL14.EGL_CONTEXT_CLIENT_VERSION, 3, EGL14.EGL_NONE}, 0) : null; EGLSurface surface = ok ? EGL14.eglCreatePbufferSurface(d, c[0], none, 0) : null;
        if (!ok || !EGL14.eglMakeCurrent(d, surface, surface, x)) throw new RuntimeException("no OpenGL context: 0x" + Integer.toHexString(EGL14.eglGetError()));
        System.out.println(GLES30.glGetString(GLES30.GL_RENDERER) + " | " + GLES30.glGetString(GLES30.GL_VERSION));
        if (!GLES30.glGetString(GLES30.GL_EXTENSIONS).contains("GL_EXT_color_buffer_float")) System.out.println("WARNING: no 32-bit float targets");
        for (String p : new String[] {"luma", "box", "coef", "glow", "final"}) { int g = GLES30.glCreateProgram();
            GLES30.glAttachShader(g, shader(GLES30.GL_VERTEX_SHADER, "#version 300 es\nvoid main(){gl_Position=vec4(vec2((gl_VertexID<<1)&2,gl_VertexID&2)*2.0-1.0,0.0,1.0);}"));
            GLES30.glAttachShader(g, shader(GLES30.GL_FRAGMENT_SHADER, text("shaders/common.glsl") + text("shaders/" + p + ".frag"))); GLES30.glLinkProgram(g); programs.put(p, g); }
        Tex mask = texture(512, 512, GLES30.GL_R32F, GLES30.GL_RED, floats("mask.f32"), false), lut = texture(1024, 1, GLES30.GL_R32F, GLES30.GL_RED, floats("lut.f32"), false);
        for (String line : text("cases.txt").split("\n")) { String[] a = line.split(" "); if (!a[1].equals("preview") || !new File(dir, a[0] + "-preview.f32").exists()) continue;
            int w = Integer.parseInt(a[2]), h = Integer.parseInt(a[3]); String[] g = text(a[0] + "-grid.json").replaceAll("[^0-9,]", "").split(","); int gw = Integer.parseInt(g[0]), gh = Integer.parseInt(g[1]); boolean hdr = a[4].equals("1");
            Tex photo = texture(w, h, GLES30.GL_RGB32F, GLES30.GL_RGB, floats(a[0] + "-preview.f32"), false), grid = texture(gw, gh, GLES30.GL_RGB32F, GLES30.GL_RGB, floats(a[0] + "-grid.f32"), false);
            Tex[] s = new Tex[4]; for (int i = 0; i < 4; i++) s[i] = texture(gw, gh, GLES30.GL_RGBA32F, GLES30.GL_RGBA, null, true);
            Tex out = texture(w, h, GLES30.GL_RGBA32F, GLES30.GL_RGBA, null, true); frame(0.4f, hdr, photo, grid, mask, lut, s, out);
            ByteBuffer all = ByteBuffer.allocateDirect(w * h * 16).order(ByteOrder.nativeOrder()), rgb = ByteBuffer.allocate(w * h * 12).order(ByteOrder.LITTLE_ENDIAN); GLES30.glReadPixels(0, 0, w, h, GLES30.GL_RGBA, GLES30.GL_FLOAT, all);
            for (int i = 0; i < w * h; i++) for (int k = 0; k < 3; k++) rgb.putFloat(all.getFloat(i * 16 + k * 4)); Files.write(Paths.get(dir, a[0] + "-preview.android.f32"), rgb.array());
            ByteBuffer one = ByteBuffer.allocateDirect(16).order(ByteOrder.nativeOrder()); long t = System.nanoTime(); for (int i = 0; i < 60; i++) { frame(i / 60f, hdr, photo, grid, mask, lut, s, out); GLES30.glReadPixels(0, 0, 1, 1, GLES30.GL_RGBA, GLES30.GL_FLOAT, one); }
            System.out.printf("android %s %dx%d %.2f ms a frame, error %d%n", a[0], w, h, (System.nanoTime() - t) / 60e6, GLES30.glGetError()); }
        System.exit(0);
    }
}
