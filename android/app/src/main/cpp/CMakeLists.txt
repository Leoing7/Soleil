cmake_minimum_required(VERSION 3.31)
project(sshdeck_android LANGUAGES CXX)

get_filename_component(NODE_MOBILE "${CMAKE_CURRENT_LIST_DIR}/../../../../nodejs-mobile" ABSOLUTE)
if(NOT EXISTS "${NODE_MOBILE}/release.sha256")
    message(FATAL_ERROR "Run bash android/scripts/fetch-node.sh before building")
endif()

add_library(node SHARED IMPORTED)
set_target_properties(node PROPERTIES IMPORTED_LOCATION "${NODE_MOBILE}/bin/${ANDROID_ABI}/libnode.so")

add_library(deck_jni SHARED node-host.cpp)
target_compile_features(deck_jni PRIVATE cxx_std_17)
target_include_directories(deck_jni SYSTEM PRIVATE "${NODE_MOBILE}/include/node")
target_link_libraries(deck_jni PRIVATE node)
