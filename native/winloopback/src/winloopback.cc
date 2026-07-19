// GoofCord Windows per-process audio loopback native addon.
//
// Implements WASAPI "process loopback" capture (ActivateAudioInterfaceAsync with
// AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK), available on Windows 10 build
// 20348+ and Windows 11. This lets us capture the system audio *tree* of a target
// process either INCLUDED (only that app) or EXCLUDED (everything except that app).
//
// GoofCord uses EXCLUDE with its own PID so viewers hear the shared movie/app but
// never GoofCord's own notification/voice audio, and INCLUDE with a chosen app PID
// to share only that app.
//
// Modeled closely on the official Microsoft "ApplicationLoopback" sample:
// https://github.com/microsoft/Windows-classic-samples/tree/main/Samples/ApplicationLoopback
//
// Output to JS is 48 kHz, 2 channel, 32-bit float, interleaved.

#include <napi.h>

#include <windows.h>
#include <initguid.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <audiopolicy.h>
#include <wrl/implements.h>
#include <psapi.h>

#include <algorithm>
#include <atomic>
#include <cstdio>
#include <string>
#include <thread>
#include <vector>

#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "Mmdevapi.lib")

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::RuntimeClass;
using Microsoft::WRL::RuntimeClassFlags;
using Microsoft::WRL::ClassicCom;
using Microsoft::WRL::FtmBase;

namespace {

constexpr DWORD kSampleRate = 48000;
constexpr WORD kChannels = 2;
constexpr WORD kBitsPerSample = 16;  // captured as PCM16, converted to f32 for JS

// Async activation completion handler. ActivateAudioInterfaceAsync requires an
// object implementing IActivateAudioInterfaceCompletionHandler; RuntimeClass with
// FtmBase gives us the required IAgileObject/free-threaded marshaling.
class ActivateCompletionHandler
    : public RuntimeClass<RuntimeClassFlags<ClassicCom>, FtmBase,
                          IActivateAudioInterfaceCompletionHandler> {
 public:
  HANDLE done_event = nullptr;

  STDMETHOD(ActivateCompleted)(IActivateAudioInterfaceAsyncOperation* op) override {
    (void)op;
    if (done_event) SetEvent(done_event);
    return S_OK;
  }
};

// One process-loopback capture session, driven on its own thread.
class LoopbackCapture {
 public:
  LoopbackCapture(DWORD pid, bool include_tree, Napi::ThreadSafeFunction data_tsfn,
                  Napi::ThreadSafeFunction err_tsfn)
      : pid_(pid),
        include_tree_(include_tree),
        data_tsfn_(std::move(data_tsfn)),
        err_tsfn_(std::move(err_tsfn)) {}

  void Start() {
    stop_event_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    thread_ = std::thread([this] { Run(); });
  }

  void Stop() {
    if (stop_event_) SetEvent(stop_event_);
    if (thread_.joinable()) thread_.join();
    if (stop_event_) {
      CloseHandle(stop_event_);
      stop_event_ = nullptr;
    }
    data_tsfn_.Release();
    err_tsfn_.Release();
  }

 private:
  void Fail(const std::string& where, HRESULT hr) {
    std::string msg = where + " failed (hr=0x" + ToHex(hr) + ")";
    err_tsfn_.BlockingCall(
        new std::string(msg),
        [](Napi::Env env, Napi::Function cb, std::string* m) {
          cb.Call({Napi::String::New(env, *m)});
          delete m;
        });
  }

  static std::string ToHex(HRESULT hr) {
    char buf[16];
    snprintf(buf, sizeof(buf), "%08lX", static_cast<unsigned long>(hr));
    return buf;
  }

  void Run() {
    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool com_inited = SUCCEEDED(hr);

    do {
      // Build the process-loopback activation params.
      AUDIOCLIENT_ACTIVATION_PARAMS params = {};
      params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
      params.ProcessLoopbackParams.TargetProcessId = pid_;
      params.ProcessLoopbackParams.ProcessLoopbackMode =
          include_tree_ ? PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
                        : PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE;

      PROPVARIANT activate_prop = {};
      activate_prop.vt = VT_BLOB;
      activate_prop.blob.cbSize = sizeof(params);
      activate_prop.blob.pBlobData = reinterpret_cast<BYTE*>(&params);

      ComPtr<ActivateCompletionHandler> handler =
          Microsoft::WRL::Make<ActivateCompletionHandler>();
      handler->done_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);

      ComPtr<IActivateAudioInterfaceAsyncOperation> async_op;
      hr = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                                       __uuidof(IAudioClient), &activate_prop,
                                       handler.Get(), &async_op);
      if (FAILED(hr)) {
        Fail("ActivateAudioInterfaceAsync", hr);
        CloseHandle(handler->done_event);
        break;
      }

      WaitForSingleObject(handler->done_event, INFINITE);
      CloseHandle(handler->done_event);

      HRESULT activate_hr = E_FAIL;
      ComPtr<IUnknown> punk;
      hr = async_op->GetActivateResult(&activate_hr, &punk);
      if (FAILED(hr) || FAILED(activate_hr)) {
        Fail("GetActivateResult", FAILED(hr) ? hr : activate_hr);
        break;
      }

      ComPtr<IAudioClient> audio_client;
      hr = punk.As(&audio_client);
      if (FAILED(hr)) {
        Fail("QueryInterface(IAudioClient)", hr);
        break;
      }

      // Fixed capture format: PCM16 48k stereo.
      WAVEFORMATEX format = {};
      format.wFormatTag = WAVE_FORMAT_PCM;
      format.nChannels = kChannels;
      format.nSamplesPerSec = kSampleRate;
      format.wBitsPerSample = kBitsPerSample;
      format.nBlockAlign = format.nChannels * format.wBitsPerSample / 8;
      format.nAvgBytesPerSec = format.nSamplesPerSec * format.nBlockAlign;
      format.cbSize = 0;

      // 20 ms buffer, event driven, loopback.
      constexpr REFERENCE_TIME kBufferHns = 20 * 10000;  // 20 ms in 100-ns units
      hr = audio_client->Initialize(
          AUDCLNT_SHAREMODE_SHARED,
          AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
          kBufferHns, 0, &format, nullptr);
      if (FAILED(hr)) {
        Fail("IAudioClient::Initialize", hr);
        break;
      }

      HANDLE sample_ready = CreateEventW(nullptr, FALSE, FALSE, nullptr);
      hr = audio_client->SetEventHandle(sample_ready);
      if (FAILED(hr)) {
        Fail("SetEventHandle", hr);
        CloseHandle(sample_ready);
        break;
      }

      ComPtr<IAudioCaptureClient> capture_client;
      hr = audio_client->GetService(IID_PPV_ARGS(&capture_client));
      if (FAILED(hr)) {
        Fail("GetService(IAudioCaptureClient)", hr);
        CloseHandle(sample_ready);
        break;
      }

      hr = audio_client->Start();
      if (FAILED(hr)) {
        Fail("IAudioClient::Start", hr);
        CloseHandle(sample_ready);
        break;
      }

      CaptureLoop(capture_client.Get(), sample_ready);

      audio_client->Stop();
      CloseHandle(sample_ready);
    } while (false);

    if (com_inited) CoUninitialize();
  }

  void CaptureLoop(IAudioCaptureClient* capture_client, HANDLE sample_ready) {
    HANDLE waits[2] = {stop_event_, sample_ready};
    std::vector<float> scratch;

    for (;;) {
      DWORD wr = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
      if (wr == WAIT_OBJECT_0) break;  // stop requested

      BYTE* data = nullptr;
      UINT32 frames = 0;
      DWORD flags = 0;
      // Drain every available packet.
      while (capture_client->GetBuffer(&data, &frames, &flags, nullptr, nullptr) == S_OK) {
        if (frames == 0) {
          capture_client->ReleaseBuffer(frames);
          break;
        }

        const size_t sample_count = static_cast<size_t>(frames) * kChannels;
        scratch.resize(sample_count);

        if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
          std::fill(scratch.begin(), scratch.end(), 0.0f);
        } else {
          const int16_t* pcm = reinterpret_cast<const int16_t*>(data);
          for (size_t i = 0; i < sample_count; ++i) {
            scratch[i] = static_cast<float>(pcm[i]) / 32768.0f;
          }
        }

        auto* payload = new std::vector<float>(scratch);
        napi_status st = data_tsfn_.BlockingCall(
            payload, [](Napi::Env env, Napi::Function cb, std::vector<float>* buf) {
              Napi::Buffer<float> js =
                  Napi::Buffer<float>::Copy(env, buf->data(), buf->size());
              cb.Call({js});
              delete buf;
            });
        if (st != napi_ok) {
          delete payload;  // TSFN closing; drop and exit
          capture_client->ReleaseBuffer(frames);
          return;
        }

        capture_client->ReleaseBuffer(frames);
      }
    }
  }

  DWORD pid_;
  bool include_tree_;
  Napi::ThreadSafeFunction data_tsfn_;
  Napi::ThreadSafeFunction err_tsfn_;
  std::thread thread_;
  HANDLE stop_event_ = nullptr;
};

LoopbackCapture* g_capture = nullptr;

// ---- Audio session enumeration (for "share only this app" mode) ----

std::wstring ProcessImageName(DWORD pid) {
  std::wstring result;
  HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (proc) {
    wchar_t path[MAX_PATH];
    DWORD size = MAX_PATH;
    if (QueryFullProcessImageNameW(proc, 0, path, &size)) {
      std::wstring full(path, size);
      size_t slash = full.find_last_of(L"\\/");
      result = (slash == std::wstring::npos) ? full : full.substr(slash + 1);
    }
    CloseHandle(proc);
  }
  return result;
}

Napi::Value EnumerateSessions(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Array out = Napi::Array::New(env);

  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  const bool com_inited = SUCCEEDED(hr) || hr == RPC_E_CHANGED_MODE;

  ComPtr<IMMDeviceEnumerator> enumerator;
  ComPtr<IMMDevice> device;
  ComPtr<IAudioSessionManager2> manager;
  ComPtr<IAudioSessionEnumerator> sessions;

  uint32_t out_index = 0;
  do {
    if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                IID_PPV_ARGS(&enumerator))))
      break;
    if (FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device))) break;
    if (FAILED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr,
                                &manager)))
      break;
    if (FAILED(manager->GetSessionEnumerator(&sessions))) break;

    int count = 0;
    if (FAILED(sessions->GetCount(&count))) break;

    std::vector<DWORD> seen;
    for (int i = 0; i < count; ++i) {
      ComPtr<IAudioSessionControl> ctrl;
      if (FAILED(sessions->GetSession(i, &ctrl))) continue;

      ComPtr<IAudioSessionControl2> ctrl2;
      if (FAILED(ctrl.As(&ctrl2))) continue;

      // Skip the system sounds session.
      if (ctrl2->IsSystemSoundsSession() == S_OK) continue;

      DWORD spid = 0;
      if (FAILED(ctrl2->GetProcessId(&spid)) || spid == 0) continue;
      if (std::find(seen.begin(), seen.end(), spid) != seen.end()) continue;
      seen.push_back(spid);

      std::wstring name = ProcessImageName(spid);
      if (name.empty()) {
        // Fall back to the session display name.
        LPWSTR disp = nullptr;
        if (SUCCEEDED(ctrl2->GetDisplayName(&disp)) && disp) {
          name = disp;
          CoTaskMemFree(disp);
        }
      }

      Napi::Object entry = Napi::Object::New(env);
      entry.Set("processId", Napi::Number::New(env, static_cast<double>(spid)));
      entry.Set("displayName",
                Napi::String::New(env, reinterpret_cast<const char16_t*>(name.c_str()),
                                  name.size()));
      out.Set(out_index++, entry);
    }
  } while (false);

  if (com_inited && hr != RPC_E_CHANGED_MODE) CoUninitialize();
  return out;
}

// start({ mode: "exclude"|"include", pid: number }, onData(Buffer), onError(string))
Napi::Value Start(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (g_capture) {
    Napi::Error::New(env, "capture already running").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  if (info.Length() < 3 || !info[0].IsObject() || !info[1].IsFunction() ||
      !info[2].IsFunction()) {
    Napi::TypeError::New(env, "expected (options, onData, onError)")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  Napi::Object opts = info[0].As<Napi::Object>();
  std::string mode = opts.Get("mode").As<Napi::String>().Utf8Value();
  DWORD pid = static_cast<DWORD>(opts.Get("pid").As<Napi::Number>().Uint32Value());
  const bool include_tree = (mode == "include");

  Napi::ThreadSafeFunction data_tsfn = Napi::ThreadSafeFunction::New(
      env, info[1].As<Napi::Function>(), "winloopback-data", 0, 1);
  Napi::ThreadSafeFunction err_tsfn = Napi::ThreadSafeFunction::New(
      env, info[2].As<Napi::Function>(), "winloopback-error", 0, 1);

  g_capture = new LoopbackCapture(pid, include_tree, std::move(data_tsfn),
                                  std::move(err_tsfn));
  g_capture->Start();

  Napi::Object result = Napi::Object::New(env);
  result.Set("sampleRate", Napi::Number::New(env, kSampleRate));
  result.Set("channels", Napi::Number::New(env, kChannels));
  return result;
}

Napi::Value Stop(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (g_capture) {
    g_capture->Stop();
    delete g_capture;
    g_capture = nullptr;
  }
  return env.Undefined();
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("enumerateSessions", Napi::Function::New(env, EnumerateSessions));
  exports.Set("start", Napi::Function::New(env, Start));
  exports.Set("stop", Napi::Function::New(env, Stop));
  return exports;
}

}  // namespace

NODE_API_MODULE(winloopback, Init)
