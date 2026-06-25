// Native face-detection addon for the Face Detect UXP plugin.
//
// Exposes a single synchronous function to JavaScript:
//
//     detect(modelPath, imagePath, scoreThreshold) -> JSON string
//
// It loads an image from disk with OpenCV, runs OpenCV's YuNet-based
// FaceDetectorYN (which handles frontal AND profile/3-4 views), and returns the
// detected face boxes + scores as a JSON string, e.g.:
//
//     {"w":640,"h":360,"faces":[{"x":..,"y":..,"w":..,"h":..,"score":0.94}]}
//
// The JS side (detector.js) parses this and applies the min-face-size filter.
//
// Build notes: this file is meant to be dropped into the Adobe UXP Hybrid
// Plugin SDK's "template-dev" project, replacing its sample .cpp, and linked
// against OpenCV (>= 4.5.4, which includes objdetect/face.hpp / FaceDetectorYN).
// See native/NATIVE_BUILD.md for full instructions.

#include "UxpAddon.h"
#include "UxpAddonShared.h"

#include <opencv2/core.hpp>
#include <opencv2/imgcodecs.hpp>
#include <opencv2/objdetect/face.hpp>

#include <string>
#include <sstream>

namespace {

// Reads a JS string argument into a std::string.
std::string GetString(addon_env env, addon_value value) {
    size_t len = 0;
    UxpAddonApis.uxp_addon_get_value_string_utf8(env, value, nullptr, 0, &len);
    std::string result;
    result.resize(len);
    size_t written = 0;
    // The buffer must hold len chars + a null terminator; std::string guarantees
    // an accessible terminator slot at [len], so capacity len+1 is valid here.
    UxpAddonApis.uxp_addon_get_value_string_utf8(env, value, &result[0], len + 1, &written);
    return result;
}

// detect(modelPath, imagePath, scoreThreshold)
addon_value Detect(addon_env env, addon_callback_info info) {
    try {
        size_t argc = 3;
        addon_value args[3] = { nullptr, nullptr, nullptr };
        UxpAddonApis.uxp_addon_get_cb_info(env, info, &argc, args, nullptr, nullptr);

        std::string modelPath = (argc > 0) ? GetString(env, args[0]) : std::string();
        std::string imagePath = (argc > 1) ? GetString(env, args[1]) : std::string();

        double scoreThr = 0.6;
        if (argc > 2) {
            UxpAddonApis.uxp_addon_get_value_double(env, args[2], &scoreThr);
        }
        const float nmsThr = 0.3f;
        const int topK = 5000;

        std::ostringstream out;

        cv::Mat img = cv::imread(imagePath, cv::IMREAD_COLOR);
        if (img.empty()) {
            out << "{\"error\":\"could not read image\",\"faces\":[]}";
        } else {
            cv::Ptr<cv::FaceDetectorYN> detector = cv::FaceDetectorYN::create(
                modelPath, "", cv::Size(img.cols, img.rows),
                static_cast<float>(scoreThr), nmsThr, topK);
            detector->setInputSize(cv::Size(img.cols, img.rows));

            cv::Mat faces;
            detector->detect(img, faces);

            out << "{\"w\":" << img.cols << ",\"h\":" << img.rows << ",\"faces\":[";
            for (int i = 0; i < faces.rows; ++i) {
                // Columns: 0..3 = x,y,w,h ; 4..13 = 5 landmarks ; 14 = score.
                const float x = faces.at<float>(i, 0);
                const float y = faces.at<float>(i, 1);
                const float w = faces.at<float>(i, 2);
                const float h = faces.at<float>(i, 3);
                const float score = faces.at<float>(i, 14);
                if (i != 0) {
                    out << ",";
                }
                out << "{\"x\":" << x << ",\"y\":" << y << ",\"w\":" << w
                    << ",\"h\":" << h << ",\"score\":" << score << "}";
            }
            out << "]}";
        }

        const std::string json = out.str();
        addon_value result = nullptr;
        UxpAddonApis.uxp_addon_create_string_utf8(env, json.c_str(), json.size(), &result);
        return result;
    } catch (...) {
        // Entry points must never throw across the boundary.
        return nullptr;
    }
}

addon_value Init(addon_env env, addon_value exports, const addon_apis& apis) {
    addon_value fn = nullptr;
    // Give the function a real name + length; passing NULL/0 here fails on this
    // SDK and leaves "detect" unattached (addon loads but has no detect()).
    if (apis.uxp_addon_create_function(env, "detect", 6, Detect, nullptr, &fn) != addon_ok) {
        apis.uxp_addon_throw_error(env, nullptr, "facedetect: create_function failed");
        return exports;
    }
    if (apis.uxp_addon_set_named_property(env, exports, "detect", fn) != addon_ok) {
        apis.uxp_addon_throw_error(env, nullptr, "facedetect: set_named_property failed");
    }
    return exports;
}

// Required second entry point. We have no global state to release.
void Terminate(addon_env) {}

} // namespace

UXP_ADDON_INIT(Init)
UXP_ADDON_TERMINATE(Terminate)
