// pen-ink — 手写笔在线笔迹识别（macOS 系统手写引擎）
//
// 用法：pen-ink [locale] [mode]  < strokes.json
// 输入：{"strokes":[[[x,y],...], ...]} 或 [{"points":[[x,y],...]}, ...]
// 输出：{"ok":true,"text":"...","error":""}
//
// 说明：
// - 走系统 CoreHandwriting 的 CHRecognizer（与 macOS 触控板手写 / 系统手写输入同一套
//   离线引擎），直接吃笔迹点列，不经过图片 OCR —— 识别更像手机手写输入，而不是
//   「把墨迹渲染成图片再读」。
// - 私有框架用 dlopen + 运行时消息发送，不编译期链接：系统升级移除/改名时返回
//   ok=false（主进程回退到 Vision 图片识别），不会让进程崩溃。
// - 不改进程前台状态：笔迹识别由子进程本地完成。

#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <objc/message.h>
#import <dlfcn.h>

typedef id (*MsgInitModeLocale)(id, SEL, int, id);
typedef void (*MsgAddPoint)(id, SEL, CGPoint);
typedef void (*MsgVoid)(id, SEL);
typedef id (*MsgRecognize)(id, SEL, id, id, id);
typedef id (*MsgTopTranscription)(id, SEL);

static void emit(BOOL ok, NSString *text, NSString *error) {
    NSDictionary *payload = @{ @"ok": @(ok), @"text": text ?: @"", @"error": error ?: @"" };
    NSData *json = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
    fwrite(json.bytes, 1, json.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSString *localeId = argc >= 2 ? [NSString stringWithUTF8String:argv[1]] : @"zh-Hans-CN";
        int mode = argc >= 3 ? atoi(argv[2]) : 4;

        NSData *data = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
        if (data.length == 0) { emit(NO, @"", @"empty-input"); return 2; }

        id root = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        NSArray *strokes = [root isKindOfClass:[NSDictionary class]] ? root[@"strokes"] : (NSArray *)root;
        if (![strokes isKindOfClass:[NSArray class]] || strokes.count == 0) { emit(NO, @"", @"bad-input"); return 2; }
        if (strokes.count > 4000) { emit(NO, @"", @"too-many-strokes"); return 2; }

        void *handle = dlopen("/System/Library/PrivateFrameworks/CoreHandwriting.framework/CoreHandwriting", RTLD_NOW);
        Class drawingCls = objc_getClass("CHDrawing");
        Class recognizerCls = objc_getClass("CHRecognizer");
        if (!handle || !drawingCls || !recognizerCls) { emit(NO, @"", @"unsupported"); return 0; }

        id drawing = ((id (*)(id, SEL))objc_msgSend)((id)drawingCls, sel_registerName("alloc"));
        drawing = ((id (*)(id, SEL))objc_msgSend)(drawing, sel_registerName("init"));
        if (!drawing) { emit(NO, @"", @"bad-drawing"); return 0; }

        NSUInteger strokeCount = 0;
        for (id strokeObj in strokes) {
            NSArray *points = nil;
            if ([strokeObj isKindOfClass:[NSDictionary class]]) {
                points = strokeObj[@"points"];
            } else if ([strokeObj isKindOfClass:[NSArray class]]) {
                points = strokeObj;
            }
            if (![points isKindOfClass:[NSArray class]] || points.count == 0) continue;
            for (id p in points) {
                if (![p isKindOfClass:[NSArray class]] || [(NSArray *)p count] < 2) continue;
                CGPoint pt = CGPointMake([[p objectAtIndex:0] doubleValue], [[p objectAtIndex:1] doubleValue]);
                ((MsgAddPoint)objc_msgSend)(drawing, sel_registerName("addPoint:"), pt);
            }
            ((MsgVoid)objc_msgSend)(drawing, sel_registerName("endStroke"));
            strokeCount++;
        }
        if (strokeCount == 0) { emit(NO, @"", @"bad-input"); return 2; }

        NSLocale *locale = [NSLocale localeWithLocaleIdentifier:localeId];
        id recognizer = ((id (*)(id, SEL))objc_msgSend)((id)recognizerCls, sel_registerName("alloc"));
        recognizer = ((MsgInitModeLocale)objc_msgSend)(recognizer, sel_registerName("initWithMode:locale:"), mode, locale);
        if (!recognizer) { emit(NO, @"", @"unsupported-locale"); return 0; }

        id result = ((MsgRecognize)objc_msgSend)(recognizer, sel_registerName("textRecognitionResultForDrawing:options:shouldCancel:"), drawing, nil, nil);
        NSString *text = result ? ((MsgTopTranscription)objc_msgSend)(result, sel_registerName("topTranscription")) : nil;
        emit(YES, text ?: @"", @"");
    }
    return 0;
}
