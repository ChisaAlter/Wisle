#include <windows.h>
#include <dwmapi.h>
#include <DispatcherQueue.h>
#include <d2d1_1.h>
#include <d2d1effects.h>
#include <windows.graphics.effects.interop.h>
#include <windows.ui.composition.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Effects.h>
#include <winrt/Windows.System.h>
#include <winrt/Windows.UI.Composition.h>
#include <winrt/Windows.UI.Composition.Desktop.h>
#include <array>
#include <cstdint>
#include <memory>
#include <utility>
#include <vector>

using namespace winrt;
using namespace Windows::Foundation;
using namespace Windows::Graphics::Effects;
using namespace Windows::UI::Composition;
using namespace Windows::UI::Composition::Desktop;

namespace {
void EnsureDispatcherQueue() {
  if (Windows::System::DispatcherQueue::GetForCurrentThread()) return;
  Windows::System::DispatcherQueueController controller{nullptr};
  DispatcherQueueOptions options{sizeof(options), DQTYPE_THREAD_CURRENT, DQTAT_COM_NONE};
  check_hresult(CreateDispatcherQueueController(options,
      reinterpret_cast<ABI::Windows::System::IDispatcherQueueController**>(put_abi(controller))));
  // The Electron UI thread owns this queue for its lifetime, not one window.
  // Retain the controller without running WinRT shutdown under DLL unload.
  detach_abi(controller);
}

using InteropEffect = ABI::Windows::Graphics::Effects::IGraphicsEffectD2D1Interop;
using NamedPropertyMapping = ABI::Windows::Graphics::Effects::GRAPHICS_EFFECT_PROPERTY_MAPPING;

struct EffectPropertyEntry {
  UINT index;
  IPropertyValue value;
};

/**
 * Lightweight COM bridge exposing Direct2D built-in effects (GaussianBlur,
 * Saturation, ColorMatrix) to Compositor::CreateEffectFactory without Win2D.
 */
struct D2D1EffectNode : winrt::implements<
    D2D1EffectNode,
    IGraphicsEffect,
    IGraphicsEffectSource,
    InteropEffect> {
  GUID effectId{};
  hstring name{};
  std::vector<IGraphicsEffectSource> sources{};
  std::vector<EffectPropertyEntry> properties{};

  explicit D2D1EffectNode(GUID id, hstring effectName)
      : effectId(id), name(std::move(effectName)) {}

  void AddSource(IGraphicsEffectSource const& src) {
    sources.push_back(src);
  }

  void SetFloatProperty(UINT index, float val) {
    properties.push_back({index, PropertyValue::CreateSingle(val).as<IPropertyValue>()});
  }

  void SetUInt32Property(UINT index, uint32_t val) {
    properties.push_back({index, PropertyValue::CreateUInt32(val).as<IPropertyValue>()});
  }

  void SetBooleanProperty(UINT index, bool val) {
    properties.push_back({index, PropertyValue::CreateBoolean(val).as<IPropertyValue>()});
  }

  void SetSingleArrayProperty(UINT index, std::array<float, 20> const& values) {
    properties.push_back({index, PropertyValue::CreateSingleArray(values).as<IPropertyValue>()});
  }

  hstring Name() const { return name; }
  void Name(hstring const& value) { name = value; }

  HRESULT STDMETHODCALLTYPE GetEffectId(GUID* id) noexcept override {
    if (!id) return E_POINTER;
    *id = effectId;
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE GetNamedPropertyMapping(
      LPCWSTR /*propertyName*/,
      UINT* /*index*/,
      NamedPropertyMapping* /*mapping*/) noexcept override {
    return E_NOTIMPL;
  }

  HRESULT STDMETHODCALLTYPE GetPropertyCount(UINT* count) noexcept override {
    if (!count) return E_POINTER;
    *count = static_cast<UINT>(properties.size());
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE GetProperty(
      UINT index,
      ABI::Windows::Foundation::IPropertyValue** value) noexcept override {
    if (!value) return E_POINTER;
    *value = nullptr;
    for (auto const& entry : properties) {
      if (entry.index == index) {
        entry.value.as<ABI::Windows::Foundation::IPropertyValue>().copy_to(value);
        return S_OK;
      }
    }
    return E_BOUNDS;
  }

  HRESULT STDMETHODCALLTYPE GetSource(
      UINT index,
      ABI::Windows::Graphics::Effects::IGraphicsEffectSource** source) noexcept override {
    if (!source) return E_POINTER;
    *source = nullptr;
    if (index >= sources.size()) return E_BOUNDS;
    sources[index].as<ABI::Windows::Graphics::Effects::IGraphicsEffectSource>().copy_to(source);
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE GetSourceCount(UINT* count) noexcept override {
    if (!count) return E_POINTER;
    *count = static_cast<UINT>(sources.size());
    return S_OK;
  }
};

enum class FrostPreset : uint8_t {
  DarkAcrylic = 0,
  LightAcrylic = 1,
  DarkCrystalFrost = 2,
  LightCrystalFrost = 3,
};

FrostPreset ResolvePreset(uint32_t tintArgb) noexcept {
  const uint32_t alpha = (tintArgb >> 24) & 0xFFu;
  const uint32_t r = (tintArgb >> 16) & 0xFFu;
  const uint32_t g = (tintArgb >> 8) & 0xFFu;
  const uint32_t b = tintArgb & 0xFFu;
  const uint32_t luma = (2126u * r + 7152u * g + 722u * b) / 10000u;
  const bool isLight = tintArgb != 0 && luma >= 128u;
  const bool isCrystalFrost = alpha > 0u && alpha < 0x10u;
  if (isCrystalFrost) {
    return isLight ? FrostPreset::LightCrystalFrost : FrostPreset::DarkCrystalFrost;
  }
  return isLight ? FrostPreset::LightAcrylic : FrostPreset::DarkAcrylic;
}

struct Backdrop {
  HWND hwnd;
  Compositor compositor;
  DesktopWindowTarget target{nullptr};
  SpriteVisual visual = compositor.CreateSpriteVisual();
  CompositionRoundedRectangleGeometry outline = compositor.CreateRoundedRectangleGeometry();
  CompositionBackdropBrush hostBackdropBrush{nullptr};
  std::array<CompositionBrush, 4> presetBrushes{nullptr, nullptr, nullptr, nullptr};
  std::array<int, 4> presetTiers{0, 0, 0, 0};
  bool visible = false;
  int activeTier = 0;
  FrostPreset activePreset = FrostPreset::DarkAcrylic;
  LONG width = -1;
  LONG height = -1;
  UINT radius = 0;

  explicit Backdrop(HWND window) : hwnd(window) {
    auto interop = compositor.as<ABI::Windows::UI::Composition::Desktop::ICompositorDesktopInterop>();
    // Below Chromium; no extra HWND, hit-test region, or change to window styles.
    check_hresult(interop->CreateDesktopWindowTarget(hwnd, FALSE,
        reinterpret_cast<ABI::Windows::UI::Composition::Desktop::IDesktopWindowTarget**>(put_abi(target))));
    visual.Clip(compositor.CreateGeometricClip(outline));
    hostBackdropBrush = compositor.CreateHostBackdropBrush();
    visual.Brush(BrushForPreset(activePreset));
  }

  CompositionBrush BuildFrostedBrush(float sigma, float saturation, float brightness, int* outTier) {
    auto sourceParam = CompositionEffectSourceParameter(L"backdrop");

    auto makeBlur = [&]() {
      auto blur = winrt::make_self<D2D1EffectNode>(CLSID_D2D1GaussianBlur, L"Blur");
      blur->AddSource(sourceParam);
      blur->SetFloatProperty(D2D1_GAUSSIANBLUR_PROP_STANDARD_DEVIATION, sigma);
      blur->SetUInt32Property(D2D1_GAUSSIANBLUR_PROP_OPTIMIZATION, D2D1_GAUSSIANBLUR_OPTIMIZATION_BALANCED);
      blur->SetUInt32Property(D2D1_GAUSSIANBLUR_PROP_BORDER_MODE, D2D1_BORDER_MODE_HARD);
      return blur;
    };

    auto makeSaturation = [&](IGraphicsEffectSource const& input) {
      auto sat = winrt::make_self<D2D1EffectNode>(CLSID_D2D1Saturation, L"Saturation");
      sat->AddSource(input);
      sat->SetFloatProperty(D2D1_SATURATION_PROP_SATURATION, saturation);
      return sat;
    };

    auto makeColorMatrix = [&](IGraphicsEffectSource const& input) {
      auto matrix = winrt::make_self<D2D1EffectNode>(CLSID_D2D1ColorMatrix, L"Brightness");
      matrix->AddSource(input);
      // Scale RGB evenly while keeping alpha at 1.0 (5x4 row-major matrix).
      const std::array<float, 20> m = {
        brightness, 0.0f, 0.0f, 0.0f,
        0.0f, brightness, 0.0f, 0.0f,
        0.0f, 0.0f, brightness, 0.0f,
        0.0f, 0.0f, 0.0f, 1.0f,
        0.0f, 0.0f, 0.0f, 0.0f,
      };
      matrix->SetSingleArrayProperty(D2D1_COLORMATRIX_PROP_COLOR_MATRIX, m);
      matrix->SetUInt32Property(D2D1_COLORMATRIX_PROP_ALPHA_MODE, D2D1_COLORMATRIX_ALPHA_MODE_PREMULTIPLIED);
      matrix->SetBooleanProperty(D2D1_COLORMATRIX_PROP_CLAMP_OUTPUT, true);
      return matrix;
    };

    auto compile = [&](IGraphicsEffect const& rootEffect) -> CompositionBrush {
      try {
        auto factory = compositor.CreateEffectFactory(rootEffect);
        auto brush = factory.CreateBrush();
        brush.SetSourceParameter(L"backdrop", hostBackdropBrush);
        return brush;
      } catch (...) {
        return nullptr;
      }
    };

    // Progressive graceful fallback: Blur+Sat+Brightness -> Blur+Sat -> Blur -> HostBackdropBrush.
    {
      auto b = makeBlur();
      auto s = makeSaturation(b.as<IGraphicsEffectSource>());
      auto c = makeColorMatrix(s.as<IGraphicsEffectSource>());
      if (auto brush = compile(c.as<IGraphicsEffect>())) {
        if (outTier) *outTier = 3;
        return brush;
      }
    }
    {
      auto b = makeBlur();
      auto s = makeSaturation(b.as<IGraphicsEffectSource>());
      if (auto brush = compile(s.as<IGraphicsEffect>())) {
        if (outTier) *outTier = 2;
        return brush;
      }
    }
    {
      auto b = makeBlur();
      if (auto brush = compile(b.as<IGraphicsEffect>())) {
        if (outTier) *outTier = 1;
        return brush;
      }
    }
    if (outTier) *outTier = 0;
    return hostBackdropBrush;
  }

  CompositionBrush BrushForPreset(FrostPreset preset) {
    const size_t idx = static_cast<size_t>(preset);
    if (presetBrushes[idx]) return presetBrushes[idx];
    CompositionBrush created{nullptr};
    int tier = 0;
    switch (preset) {
      case FrostPreset::DarkAcrylic:
        created = BuildFrostedBrush(18.0f, 1.85f, 0.76f, &tier);
        break;
      case FrostPreset::LightAcrylic:
        created = BuildFrostedBrush(18.0f, 1.95f, 1.06f, &tier);
        break;
      case FrostPreset::DarkCrystalFrost:
        created = BuildFrostedBrush(14.0f, 1.90f, 0.82f, &tier);
        break;
      case FrostPreset::LightCrystalFrost:
        created = BuildFrostedBrush(14.0f, 2.00f, 1.04f, &tier);
        break;
    }
    presetBrushes[idx] = created ? created : hostBackdropBrush;
    presetTiers[idx] = created ? tier : 0;
    return presetBrushes[idx];
  }

  void Update(bool enabled, UINT radiusDip, uint32_t tintArgb = 0) {
    if (!enabled) {
      if (visible) {
        target.Root(nullptr);
        BOOL hostBackdrop = FALSE;
        check_hresult(DwmSetWindowAttribute(hwnd, DWMWA_USE_HOSTBACKDROPBRUSH, &hostBackdrop, sizeof(hostBackdrop)));
        visible = false;
        activeTier = 0;
      }
      return;
    }
    const FrostPreset nextPreset = ResolvePreset(tintArgb);
    if (nextPreset != activePreset || !visible) {
      activePreset = nextPreset;
      visual.Brush(BrushForPreset(activePreset));
    }
    activeTier = presetTiers[static_cast<size_t>(activePreset)];
    RECT bounds{};
    check_bool(GetClientRect(hwnd, &bounds));
    const UINT dpi = GetDpiForWindow(hwnd);
    if (width != bounds.right || height != bounds.bottom || radius != radiusDip * dpi) {
      width = bounds.right;
      height = bounds.bottom;
      radius = radiusDip * dpi;
      const float scaledRadius = static_cast<float>(radius) / USER_DEFAULT_SCREEN_DPI;
      const Windows::Foundation::Numerics::float2 size{
        static_cast<float>(width),
        static_cast<float>(height),
      };
      visual.Size(size);
      outline.Size(size);
      outline.CornerRadius({scaledRadius, scaledRadius});
    }
    if (!visible) {
      BOOL hostBackdrop = TRUE;
      check_hresult(DwmSetWindowAttribute(hwnd, DWMWA_USE_HOSTBACKDROPBRUSH, &hostBackdrop, sizeof(hostBackdrop)));
      target.Root(visual);
      visible = true;
    }
  }
};
}

extern "C" __declspec(dllexport) int IsSystemTransparencyEnabled() noexcept {
  DWORD value = 1;
  DWORD size = sizeof(value);
  const LSTATUS status = RegGetValueW(
      HKEY_CURRENT_USER,
      L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
      L"EnableTransparency",
      RRF_RT_REG_DWORD,
      nullptr,
      &value,
      &size);
  if (status == ERROR_SUCCESS && value == 0) {
    return 0;
  }
  return 1;
}

extern "C" __declspec(dllexport) HRESULT CreateWindowAcrylic(HWND hwnd, Backdrop** result) noexcept {
  try {
    EnsureDispatcherQueue();
    *result = std::make_unique<Backdrop>(hwnd).release();
    return S_OK;
  } catch (...) { return to_hresult(); }
}

extern "C" __declspec(dllexport) HRESULT UpdateWindowAcrylic(Backdrop* backdrop, int enabled, UINT radiusDip) noexcept {
  try {
    backdrop->Update(enabled != 0, radiusDip, 0);
    return S_OK;
  } catch (...) { return to_hresult(); }
}

extern "C" __declspec(dllexport) HRESULT UpdateWindowAcrylicTint(
    Backdrop* backdrop, int enabled, UINT radiusDip, uint32_t tintArgb) noexcept {
  try {
    backdrop->Update(enabled != 0, radiusDip, tintArgb);
    return S_OK;
  } catch (...) { return to_hresult(); }
}

extern "C" __declspec(dllexport) int GetWindowAcrylicActiveTier(Backdrop* backdrop) noexcept {
  if (!backdrop) return -1;
  return backdrop->visible ? backdrop->activeTier : 0;
}

extern "C" __declspec(dllexport) void DestroyWindowAcrylic(Backdrop* backdrop) noexcept {
  delete backdrop;
}
