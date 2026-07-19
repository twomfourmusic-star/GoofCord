{
  "targets": [
    {
      "target_name": "winloopback",
      "conditions": [
        ["OS=='win'", {
          "sources": ["src/winloopback.cc"],
          "include_dirs": [
            "<!@(node -p \"require('node-addon-api').include\")"
          ],
          "defines": [
            "NAPI_VERSION=8",
            "_WIN32_WINNT=0x0A00",
            "NOMINMAX"
          ],
          "libraries": [
            "ole32.lib",
            "Mmdevapi.lib"
          ],
          "msvs_settings": {
            "VCCLCompilerTool": {
              "ExceptionHandling": 1,
              "AdditionalOptions": ["/std:c++17"]
            }
          }
        }]
      ]
    }
  ]
}
