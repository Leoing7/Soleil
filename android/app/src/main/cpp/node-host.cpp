#include <jni.h>
#include <node.h>
#include <node_buffer.h>

#include <algorithm>
#include <cstdlib>
#include <string>

namespace {
thread_local JNIEnv* env;
thread_local jclass codec;
thread_local jmethodID seal_method;
thread_local jmethodID open_method;
thread_local std::string token;

std::string string_arg(JNIEnv* jni, jstring value) {
    const char* bytes = jni->GetStringUTFChars(value, nullptr);
    if (!bytes) return {};
    std::string text(bytes);
    jni->ReleaseStringUTFChars(value, bytes);
    return text;
}

void take_token(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* isolate = args.GetIsolate();
    args.GetReturnValue().Set(v8::String::NewFromUtf8(isolate, token.c_str()).ToLocalChecked());
    std::fill(token.begin(), token.end(), '\0');
    token.clear();
}

void transform(const v8::FunctionCallbackInfo<v8::Value>& args, jmethodID operation) {
    auto* isolate = args.GetIsolate();
    auto error = [&] {
        isolate->ThrowException(v8::Exception::Error(
            v8::String::NewFromUtf8Literal(isolate, "Android Keystore operation failed")));
    };
    if (args.Length() != 1 || !node::Buffer::HasInstance(args[0])) {
        error();
        return;
    }
    auto size = static_cast<jsize>(node::Buffer::Length(args[0]));
    jbyteArray input = env->NewByteArray(size);
    if (input) {
        env->SetByteArrayRegion(input, 0, size,
                               reinterpret_cast<const jbyte*>(node::Buffer::Data(args[0])));
    }
    jbyteArray output = nullptr;
    if (!env->ExceptionCheck() && input) {
        output = static_cast<jbyteArray>(env->CallStaticObjectMethod(codec, operation, input));
    }
    if (input) env->DeleteLocalRef(input);
    if (env->ExceptionCheck() || !output) {
        env->ExceptionClear();
        error();
        return;
    }
    jsize length = env->GetArrayLength(output);
    jbyte* bytes = env->GetByteArrayElements(output, nullptr);
    v8::Local<v8::Object> buffer;
    bool ok = bytes && node::Buffer::Copy(isolate, reinterpret_cast<char*>(bytes), length).ToLocal(&buffer);
    if (bytes) {
        std::fill(bytes, bytes + length, 0);
        env->ReleaseByteArrayElements(output, bytes, 0);
    }
    env->DeleteLocalRef(output);
    if (env->ExceptionCheck()) env->ExceptionClear();
    if (ok) args.GetReturnValue().Set(buffer);
    else error();
}

void seal(const v8::FunctionCallbackInfo<v8::Value>& args) { transform(args, seal_method); }
void open(const v8::FunctionCallbackInfo<v8::Value>& args) { transform(args, open_method); }

void register_binding(v8::Local<v8::Object> exports, v8::Local<v8::Value>,
                      v8::Local<v8::Context>, void*) {
    NODE_SET_METHOD(exports, "takeToken", take_token);
    NODE_SET_METHOD(exports, "seal", seal);
    NODE_SET_METHOD(exports, "open", open);
}

NODE_MODULE_LINKED(sshdeck_android, register_binding)
}  // namespace

extern "C" JNIEXPORT jint JNICALL Java_dev_sshdeck_android_CoreRuntime_runNode(
    JNIEnv* jni, jobject, jstring entry, jstring state, jstring socket, jstring auth, jstring cache) {
    env = jni;
    codec = jni->FindClass("dev/sshdeck/android/SecretCodec");
    if (!codec) return 1;
    seal_method = jni->GetStaticMethodID(codec, "seal", "([B)[B");
    if (!seal_method) return 1;
    open_method = jni->GetStaticMethodID(codec, "open", "([B)[B");
    if (!open_method) return 1;
    token = string_arg(jni, auth);

    std::string name = "node";
    auto script = string_arg(jni, entry);
    auto directory = string_arg(jni, state);
    auto endpoint = string_arg(jni, socket);
    auto scratch = string_arg(jni, cache);
    setenv("HOME", directory.c_str(), 1);
    setenv("TMPDIR", scratch.c_str(), 1);
    setenv("SSHDECK_DATA", directory.c_str(), 1);
    char* argv[] = {name.data(), script.data(), endpoint.data(), nullptr};
    return node::Start(3, argv);
}
