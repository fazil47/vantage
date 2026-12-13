// Records what a program asks Metal to do, for Vantage's debugger, the way
// GPU debuggers such as RenderDoc see a program: by sitting between it and the
// graphics API. The debugger injects this library at launch
// (DYLD_INSERT_LIBRARIES); it hooks Metal's methods through the Objective-C
// runtime, so it sees every Metal call whatever made it (wgpu, or Metal used
// directly), and appends one JSON line per call to a log in memory. At each
// stop the debugger reads the log from where it last stopped reading, so each
// step of the program is shown with the Metal calls it made.
//
// Metal's classes are private and differ per GPU, so each is hooked the first
// time an object of it turns up: the device's at load, and then the classes of
// what the device makes (queues, command buffers, encoders, textures, buffers).
//
// `vantage_metal_snapshot` copies a texture into memory the debugger can read,
// for showing it as an image; the debugger calls it while the program is
// stopped, and `vantage_metal_buffer_snapshot` a buffer's bytes. So that a
// texture or small buffer a step changed can be shown before and after, the
// first write to each in a step (a render pass into it, a copy or fill into
// it, or bytes written from the CPU into a texture) first copies what it
// held, which `vantage_metal_before` finds; the debugger counts the steps.
// A buffer the CPU can read is logged with where its bytes are, so the
// debugger compares them itself. Each resource the program makes logs
// `destroy` when it is freed.

#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>
#import <execinfo.h>
#import <objc/runtime.h>
#import <os/lock.h>

// The log: JSON lines, and how many bytes of it there are. Read by the debugger.
__attribute__((visibility("default"))) char *vantage_metal_log = NULL;
__attribute__((visibility("default"))) size_t vantage_metal_log_length = 0;
static size_t log_capacity = 0;
static unsigned long long sequence = 0;
static os_unfair_lock log_lock = OS_UNFAIR_LOCK_INIT;

// The last texture snapshot: its pixels, rows of `bytes_per_row` bytes.
__attribute__((visibility("default"))) void *vantage_metal_pixels = NULL;
__attribute__((visibility("default"))) size_t vantage_metal_pixels_length = 0;

// Which step the program is in: the debugger adds one each time it lets the
// program run on.
__attribute__((visibility("default"))) volatile unsigned long long vantage_metal_step = 0;

static id<MTLCommandQueue> snapshot_queue = nil;

// The program's command buffers committed and not yet finished by the GPU:
// a read waits for them, so it sees what they wrote.
static NSMutableSet *inflight = nil;

static void waitForProgram(void) {
    NSArray *running;
    @synchronized(inflight) {
        running = inflight.allObjects;
    }
    for (id<MTLCommandBuffer> commands in running) [commands waitUntilCompleted];
}
// Set while Vantage itself uses Metal, which is not the program's doing.
static BOOL quiet = NO;
static NSMutableSet<NSString *> *hooked = nil;

static void append(NSString *line) {
    const char *bytes = line.UTF8String;
    size_t length = strlen(bytes);
    os_unfair_lock_lock(&log_lock);
    if (vantage_metal_log_length + length + 1 > log_capacity) {
        size_t capacity = log_capacity ? log_capacity * 2 : 1 << 20;
        while (capacity < vantage_metal_log_length + length + 1) capacity *= 2;
        char *grown = realloc(vantage_metal_log, capacity);
        if (!grown) {
            os_unfair_lock_unlock(&log_lock);
            return;
        }
        vantage_metal_log = grown;
        log_capacity = capacity;
    }
    memcpy(vantage_metal_log + vantage_metal_log_length, bytes, length);
    vantage_metal_log[vantage_metal_log_length + length] = '\n';
    vantage_metal_log_length += length + 1;
    os_unfair_lock_unlock(&log_lock);
}

// One call, as a JSON object: `op` and the fields given.
static void record(NSString *op, NSDictionary *fields) {
    if (quiet) return;
    NSMutableDictionary *entry = [fields mutableCopy] ?: [NSMutableDictionary dictionary];
    entry[@"op"] = op;
    os_unfair_lock_lock(&log_lock);
    entry[@"n"] = @(++sequence);
    os_unfair_lock_unlock(&log_lock);
    NSData *json = [NSJSONSerialization dataWithJSONObject:entry options:0 error:nil];
    if (json) append([[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]);
}

static NSString *ref(id object) {
    return object ? [NSString stringWithFormat:@"0x%lx", (unsigned long)(uintptr_t)(__bridge void *)object] : @"";
}

// The original implementations of hooked methods, by class and selector:
// classes can share a selector (every encoder has `endEncoding`) and each
// keeps its own.
typedef struct {
    Class cls;
    SEL selector;
    IMP original;
} Hooked;
static Hooked originals[512];
static int original_count = 0;

// The original implementation of `selector` for `object`, looked up through
// its class and superclasses.
static IMP original(id object, SEL selector) {
    for (Class cls = object_getClass(object); cls; cls = class_getSuperclass(cls)) {
        for (int index = 0; index < original_count; index++) {
            if (originals[index].cls == cls && originals[index].selector == selector) return originals[index].original;
        }
    }
    return NULL;
}

// Replaces `selector`'s method on `cls` with `block`, which reaches the
// original through `original`. Each class and selector once.
static void hook(Class cls, SEL selector, id block) {
    @synchronized(hooked) {
        NSString *key = [NSString stringWithFormat:@"%s %s", class_getName(cls), sel_getName(selector)];
        if ([hooked containsObject:key] || original_count == 512) return;
        Method method = class_getInstanceMethod(cls, selector);
        if (!method) return;
        [hooked addObject:key];
        IMP previous = method_getImplementation(method);
        // On the class itself, so a superclass shared with others is untouched.
        IMP replacement = imp_implementationWithBlock(block);
        if (!class_addMethod(cls, selector, replacement, method_getTypeEncoding(method))) {
            method_setImplementation(method, replacement);
        }
        originals[original_count++] = (Hooked){cls, selector, previous};
    }
}

static NSDictionary *describeTexture(id<MTLTexture> texture) {
    return @{
        @"id": ref(texture),
        @"label": texture.label ?: @"",
        @"width": @(texture.width),
        @"height": @(texture.height),
        @"format": @(texture.pixelFormat),
        @"usage": @(texture.usage),
        @"storage": @(texture.storageMode),
        @"framebufferOnly": @(texture.framebufferOnly),
    };
}

// --- Before a step's writes -----------------------------------------------

// For each texture written, by id: a copy of what it held before the first
// write of the step `step`.
static NSMutableDictionary<NSString *, NSDictionary *> *befores = nil;

// Whether `texture` is to be copied before being written in this step: one
// that can be copied (2D, one sample, in memory), not yet copied this step.
static BOOL needsBefore(id<MTLTexture> texture) {
    if (!texture || texture.framebufferOnly || texture.textureType != MTLTextureType2D || texture.sampleCount != 1 ||
        texture.storageMode == MTLStorageModeMemoryless) {
        return NO;
    }
    @synchronized(befores) {
        return [befores[ref(texture)][@"step"] unsignedLongLongValue] != vantage_metal_step + 1;
    }
}

// Copies what `texture` holds now, in `blit`, into its before-copy.
static void keepBefore(id<MTLBlitCommandEncoder> blit, id<MTLTexture> texture) {
    if (!needsBefore(texture)) return;
    BOOL wasQuiet = quiet;
    quiet = YES;
    id<MTLTexture> copy;
    @synchronized(befores) {
        copy = befores[ref(texture)][@"copy"];
    }
    if (!copy || copy.width != texture.width || copy.height != texture.height || copy.pixelFormat != texture.pixelFormat) {
        MTLTextureDescriptor *descriptor = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:texture.pixelFormat
                                                                                               width:texture.width
                                                                                              height:texture.height
                                                                                           mipmapped:NO];
        descriptor.usage = MTLTextureUsageShaderRead;
        descriptor.storageMode = MTLStorageModePrivate;
        copy = [texture.device newTextureWithDescriptor:descriptor];
    }
    if (copy) {
        [blit copyFromTexture:texture sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0, 0, 0)
                   sourceSize:MTLSizeMake(texture.width, texture.height, 1)
                    toTexture:copy destinationSlice:0 destinationLevel:0 destinationOrigin:MTLOriginMake(0, 0, 0)];
        @synchronized(befores) {
            // Counted from one, so a texture never copied reads as step 0.
            befores[ref(texture)] = @{@"copy": copy, @"step": @(vantage_metal_step + 1)};
        }
    }
    quiet = wasQuiet;
}

// The largest buffer whose bytes are kept from before a step.
static const NSUInteger MAX_BUFFER_BYTES = 64 * 1024;
// The largest buffer read back to be shown.
static const NSUInteger MAX_READ_BYTES = 4 * 1024 * 1024;

// Copies, in `blit`, what `buffer` holds now into its before-copy, if it is
// small enough to show and not yet copied this step.
static void keepBeforeBuffer(id<MTLBlitCommandEncoder> blit, id<MTLBuffer> buffer) {
    if (!buffer || buffer.length > MAX_BUFFER_BYTES) return;
    @synchronized(befores) {
        if ([befores[ref(buffer)][@"step"] unsignedLongLongValue] == vantage_metal_step + 1) return;
    }
    BOOL wasQuiet = quiet;
    quiet = YES;
    id<MTLBuffer> copy;
    @synchronized(befores) {
        copy = befores[ref(buffer)][@"copy"];
    }
    if (!copy || copy.length != buffer.length) copy = [buffer.device newBufferWithLength:buffer.length options:MTLResourceStorageModePrivate];
    if (copy) {
        [blit copyFromBuffer:buffer sourceOffset:0 toBuffer:copy destinationOffset:0 size:buffer.length];
        @synchronized(befores) {
            befores[ref(buffer)] = @{@"copy": copy, @"step": @(vantage_metal_step + 1)};
        }
    }
    quiet = wasQuiet;
}

// Says when the resource it is attached to is freed: the runtime releases it
// along with the resource.
@interface VantageGone : NSObject
@property(nonatomic, copy) NSString *resource;
@end

@implementation VantageGone
- (void)dealloc {
    record(@"destroy", @{@"id": _resource ?: @""});
    @synchronized(befores) {
        [befores removeObjectForKey:_resource];
    }
}
@end

static char gone_key;

static void watchGone(id resource) {
    VantageGone *gone = [VantageGone new];
    gone.resource = ref(resource);
    objc_setAssociatedObject(resource, &gone_key, gone, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

// Copies, in a blit pass of their own in `commands`, what the textures a
// render pass is about to store into held.
static void keepBeforePass(id<MTLCommandBuffer> commands, MTLRenderPassDescriptor *pass) {
    NSMutableArray<id<MTLTexture>> *targets = [NSMutableArray array];
    for (NSUInteger index = 0; index < 8; index++) {
        MTLRenderPassColorAttachmentDescriptor *color = pass.colorAttachments[index];
        if (color.texture && color.storeAction != MTLStoreActionDontCare && needsBefore(color.texture)) [targets addObject:color.texture];
    }
    id<MTLTexture> depth = pass.depthAttachment.texture;
    if (depth && pass.depthAttachment.storeAction != MTLStoreActionDontCare && needsBefore(depth)) [targets addObject:depth];
    if (!targets.count) return;
    quiet = YES;
    id<MTLBlitCommandEncoder> blit = [commands blitCommandEncoder];
    for (id<MTLTexture> target in targets) keepBefore(blit, target);
    [blit endEncoding];
    quiet = NO;
}

// What texture or buffer `address` held before the latest step that wrote
// it first did: the address of the copy, or 0.
__attribute__((visibility("default"))) uintptr_t vantage_metal_before(uintptr_t address) {
    NSString *key = [NSString stringWithFormat:@"0x%lx", (unsigned long)address];
    @synchronized(befores) {
        // The copy from before its latest written step: a write the program
        // recorded in one step may be run by the GPU in a later one.
        return (uintptr_t)(__bridge void *)befores[key][@"copy"];
    }
}

// A buffer: its size, and where its bytes are for the CPU (none if only the
// GPU holds them), so the debugger can read them directly.
static NSDictionary *describeBuffer(id<MTLBuffer> buffer) {
    BOOL shared = buffer.storageMode != MTLStorageModePrivate;
    return @{
        @"id": ref(buffer),
        @"length": @(buffer.length),
        @"storage": @(buffer.storageMode),
        @"contents": shared ? [NSString stringWithFormat:@"0x%lx", (unsigned long)(uintptr_t)buffer.contents] : @"",
    };
}

// Where the program is: the return addresses on the calling thread's stack,
// so the debugger can tell which of the program's functions made something.
static NSArray<NSString *> *callers(void) {
    void *addresses[48];
    int count = backtrace(addresses, 48);
    NSMutableArray<NSString *> *stack = [NSMutableArray arrayWithCapacity:count];
    for (int index = 0; index < count; index++) {
        [stack addObject:[NSString stringWithFormat:@"0x%lx", (unsigned long)(uintptr_t)addresses[index]]];
    }
    return stack;
}

// `fields` with where the program was when it made the resource.
static NSDictionary *made(NSDictionary *fields) {
    NSMutableDictionary *entry = [fields mutableCopy];
    entry[@"stack"] = callers();
    return entry;
}

static void hookResource(id object);
static void hookEncoder(id encoder);
static void hookCommandBuffer(id buffer);

// --- Resources -------------------------------------------------------------


static void hookResource(id object) {
    Class cls = object_getClass(object);
    if ([object conformsToProtocol:@protocol(MTLTexture)]) {
        hook(cls, @selector(setLabel:), ^(id self, NSString *label) {
            ((void (*)(id, SEL, NSString *))original(self, @selector(setLabel:)))(self, @selector(setLabel:), label);
            record(@"label", @{@"id": ref(self), @"label": label ?: @""});
        });
        hook(cls, @selector(replaceRegion:mipmapLevel:withBytes:bytesPerRow:),
             ^(id self, MTLRegion region, NSUInteger level, const void *bytes, NSUInteger perRow) {
                 if (!quiet && snapshot_queue && needsBefore(self)) {
                     quiet = YES;
                     id<MTLCommandBuffer> commands = [snapshot_queue commandBuffer];
                     id<MTLBlitCommandEncoder> blit = [commands blitCommandEncoder];
                     keepBefore(blit, self);
                     [blit endEncoding];
                     [commands commit];
                     [commands waitUntilCompleted];
                     quiet = NO;
                 }
                 ((void (*)(id, SEL, MTLRegion, NSUInteger, const void *, NSUInteger))original(self, @selector(replaceRegion:mipmapLevel:withBytes:bytesPerRow:)))(self, @selector(replaceRegion:mipmapLevel:withBytes:bytesPerRow:), region, level, bytes, perRow);
                 record(@"write texture", @{@"id": ref(self), @"width": @(region.size.width), @"height": @(region.size.height)});
             });
    } else if ([object conformsToProtocol:@protocol(MTLBuffer)]) {
        hook(cls, @selector(setLabel:), ^(id self, NSString *label) {
            ((void (*)(id, SEL, NSString *))original(self, @selector(setLabel:)))(self, @selector(setLabel:), label);
            record(@"label", @{@"id": ref(self), @"label": label ?: @""});
        });
    }
}

// --- Device ----------------------------------------------------------------


// The names Metal source gives each vertex function's inputs: by location
// (`name [[attribute(n)]]`, in the struct `<function>Input`), and, where
// the function reads its vertex buffers itself (as naga writes them for
// wgpu, `name = unpack…(vb_<buffer>_elem.data[<offset>], …)`), by buffer
// index and byte offset (`<buffer>:<offset>`). By library and function
// name, then by function once one is made.
static NSMutableDictionary<NSString *, NSDictionary *> *libraryInputs = nil;
static NSMutableDictionary<NSString *, NSDictionary *> *inputNames = nil;

static NSDictionary *inputsInSource(NSString *source) {
    NSMutableDictionary *functions = [NSMutableDictionary dictionary];
    NSRange all = NSMakeRange(0, source.length);
    NSRegularExpression *structs = [NSRegularExpression regularExpressionWithPattern:@"struct\\s+(\\w+?)Input\\s*\\{([^}]*)\\}" options:0 error:nil];
    NSRegularExpression *fields = [NSRegularExpression regularExpressionWithPattern:@"(\\w+)\\s*\\[\\[\\s*attribute\\(\\s*(\\d+)\\s*\\)\\s*\\]\\]" options:0 error:nil];
    for (NSTextCheckingResult *found in [structs matchesInString:source options:0 range:all]) {
        NSString *body = [source substringWithRange:[found rangeAtIndex:2]];
        NSMutableDictionary *names = [NSMutableDictionary dictionary];
        for (NSTextCheckingResult *field in [fields matchesInString:body options:0 range:NSMakeRange(0, body.length)]) {
            names[[@"loc:" stringByAppendingString:[body substringWithRange:[field rangeAtIndex:2]]]] = [body substringWithRange:[field rangeAtIndex:1]];
        }
        if (names.count) functions[[source substringWithRange:[found rangeAtIndex:1]]] = names;
    }
    NSRegularExpression *vertices = [NSRegularExpression regularExpressionWithPattern:@"vertex\\s+\\w+\\s+(\\w+)\\s*\\(" options:0 error:nil];
    NSRegularExpression *pulls = [NSRegularExpression regularExpressionWithPattern:@"(\\w+)\\s*=\\s*unpack\\w*\\(\\s*vb_(\\d+)_elem\\.data\\[(\\d+)\\]" options:0 error:nil];
    NSArray<NSTextCheckingResult *> *entries = [vertices matchesInString:source options:0 range:all];
    for (NSUInteger at = 0; at < entries.count; at++) {
        NSUInteger from = entries[at].range.location;
        NSUInteger to = at + 1 < entries.count ? entries[at + 1].range.location : source.length;
        NSString *function = [source substringWithRange:[entries[at] rangeAtIndex:1]];
        NSMutableDictionary *names = [functions[function] mutableCopy] ?: [NSMutableDictionary dictionary];
        for (NSTextCheckingResult *pull in [pulls matchesInString:source options:0 range:NSMakeRange(from, to - from)]) {
            NSString *key = [NSString stringWithFormat:@"%@:%@", [source substringWithRange:[pull rangeAtIndex:2]], [source substringWithRange:[pull rangeAtIndex:3]]];
            names[key] = [source substringWithRange:[pull rangeAtIndex:1]];
        }
        if (names.count) functions[function] = names;
    }
    return functions;
}

static void hookLibrary(id library) {
    Class cls = object_getClass(library);
    id (^named)(id, NSString *, id) = ^id(id self, NSString *name, id function) {
        if (function) {
            @synchronized(inputNames) {
                NSDictionary *names = libraryInputs[ref(self)][name];
                if (names) inputNames[ref(function)] = names;
            }
        }
        return function;
    };
    hook(cls, @selector(newFunctionWithName:), ^id(id self, NSString *name) {
        return named(self, name, ((id (*)(id, SEL, NSString *))original(self, @selector(newFunctionWithName:)))(self, @selector(newFunctionWithName:), name));
    });
    hook(cls, @selector(newFunctionWithName:constantValues:error:), ^id(id self, NSString *name, id values, NSError **error) {
        return named(self, name, ((id (*)(id, SEL, NSString *, id, NSError **))original(self, @selector(newFunctionWithName:constantValues:error:)))(self, @selector(newFunctionWithName:constantValues:error:), name, values, error));
    });
}

// A render pipeline's vertex layout: each attribute's format (an
// MTLVertexFormat), offset and buffer index, and each buffer's stride and
// step function; nil if it reads no vertex buffers.
static NSDictionary *describePipeline(id state, MTLRenderPipelineDescriptor *descriptor) {
    MTLVertexDescriptor *vertices = descriptor.vertexDescriptor;
    if (!vertices) return nil;
    NSMutableArray *attributes = [NSMutableArray array];
    NSMutableDictionary *layouts = [NSMutableDictionary dictionary];
    // The vertex function's names for its inputs, by location: Metal's
    // reflection has them for some functions, the shader's source for others.
    NSMutableDictionary<NSString *, NSString *> *names = [NSMutableDictionary dictionary];
    @synchronized(inputNames) {
        [names addEntriesFromDictionary:inputNames[ref(descriptor.vertexFunction)] ?: @{}];
    }
    for (MTLVertexAttribute *input in descriptor.vertexFunction.vertexAttributes ?: @[]) {
        if (input.name) names[[NSString stringWithFormat:@"loc:%lu", (unsigned long)input.attributeIndex]] = input.name;
    }
    for (NSUInteger index = 0; index < 31; index++) {
        MTLVertexAttributeDescriptor *attribute = vertices.attributes[index];
        if (attribute.format == MTLVertexFormatInvalid) continue;
        [attributes addObject:@{@"location": @(index), @"format": @(attribute.format), @"offset": @(attribute.offset), @"buffer": @(attribute.bufferIndex),
                                @"name": names[[NSString stringWithFormat:@"loc:%lu", (unsigned long)index]]
                                    ?: names[[NSString stringWithFormat:@"%lu:%lu", (unsigned long)attribute.bufferIndex, (unsigned long)attribute.offset]] ?: @""}];
        MTLVertexBufferLayoutDescriptor *layout = vertices.layouts[attribute.bufferIndex];
        layouts[[NSString stringWithFormat:@"%lu", (unsigned long)attribute.bufferIndex]] =
            @{@"stride": @(layout.stride), @"step": @(layout.stepFunction)};
    }
    if (attributes.count == 0) return nil;
    return @{@"id": ref(state), @"label": descriptor.label ?: @"", @"attributes": attributes, @"layouts": layouts};
}

static void hookDevice(id<MTLDevice> device) {
    Class cls = object_getClass(device);
    hook(cls, @selector(newLibraryWithSource:options:error:), ^id(id self, NSString *source, id options, NSError **error) {
        id library = ((id (*)(id, SEL, NSString *, id, NSError **))original(self, @selector(newLibraryWithSource:options:error:)))(self, @selector(newLibraryWithSource:options:error:), source, options, error);
        if (library && source) {
            hookLibrary(library);
            @synchronized(inputNames) {
                libraryInputs[ref(library)] = inputsInSource(source);
            }
        }
        return library;
    });
    hook(cls, @selector(newRenderPipelineStateWithDescriptor:error:), ^id(id self, MTLRenderPipelineDescriptor *descriptor, NSError **error) {
        id state = ((id (*)(id, SEL, MTLRenderPipelineDescriptor *, NSError **))original(self, @selector(newRenderPipelineStateWithDescriptor:error:)))(self, @selector(newRenderPipelineStateWithDescriptor:error:), descriptor, error);
        NSDictionary *described = state ? describePipeline(state, descriptor) : nil;
        if (described) record(@"pipeline", described);
        return state;
    });
    hook(cls, @selector(newRenderPipelineStateWithDescriptor:options:reflection:error:),
         ^id(id self, MTLRenderPipelineDescriptor *descriptor, MTLPipelineOption options, MTLAutoreleasedRenderPipelineReflection *reflection, NSError **error) {
             id state = ((id (*)(id, SEL, MTLRenderPipelineDescriptor *, MTLPipelineOption, MTLAutoreleasedRenderPipelineReflection *, NSError **))original(self, @selector(newRenderPipelineStateWithDescriptor:options:reflection:error:)))(self, @selector(newRenderPipelineStateWithDescriptor:options:reflection:error:), descriptor, options, reflection, error);
             NSDictionary *described = state ? describePipeline(state, descriptor) : nil;
             if (described) record(@"pipeline", described);
             return state;
         });
    hook(cls, @selector(newTextureWithDescriptor:), ^id(id self, MTLTextureDescriptor *descriptor) {
        id texture = ((id (*)(id, SEL, MTLTextureDescriptor *))original(self, @selector(newTextureWithDescriptor:)))(self, @selector(newTextureWithDescriptor:), descriptor);
        if (texture) {
            hookResource(texture);
            if (!quiet) watchGone(texture);
            if (!quiet) record(@"new texture", made(describeTexture(texture)));
        }
        return texture;
    });
    hook(cls, @selector(newBufferWithLength:options:), ^id(id self, NSUInteger length, MTLResourceOptions options) {
        id buffer = ((id (*)(id, SEL, NSUInteger, MTLResourceOptions))original(self, @selector(newBufferWithLength:options:)))(self, @selector(newBufferWithLength:options:), length, options);
        if (buffer) {
            hookResource(buffer);
            if (!quiet) watchGone(buffer);
            if (!quiet) record(@"new buffer", made(describeBuffer(buffer)));
        }
        return buffer;
    });
    hook(cls, @selector(newBufferWithBytes:length:options:),
         ^id(id self, const void *bytes, NSUInteger length, MTLResourceOptions options) {
             id buffer = ((id (*)(id, SEL, const void *, NSUInteger, MTLResourceOptions))original(self, @selector(newBufferWithBytes:length:options:)))(self, @selector(newBufferWithBytes:length:options:), bytes, length, options);
             if (buffer) {
                 hookResource(buffer);
                 if (!quiet) watchGone(buffer);
            if (!quiet) record(@"new buffer", made(describeBuffer(buffer)));
             }
             return buffer;
         });
    id (^queue)(id) = ^id(id made) {
        if (made) {
            if (!snapshot_queue && !quiet) {
                quiet = YES;
                snapshot_queue = [device newCommandQueue];
                quiet = NO;
            }
            Class queueClass = object_getClass(made);
            hook(queueClass, @selector(commandBuffer), ^id(id self) {
                id buffer = ((id (*)(id, SEL))original(self, @selector(commandBuffer)))(self, @selector(commandBuffer));
                if (buffer) hookCommandBuffer(buffer);
                return buffer;
            });
            hook(queueClass, @selector(commandBufferWithUnretainedReferences), ^id(id self) {
                id buffer = ((id (*)(id, SEL))original(self, @selector(commandBufferWithUnretainedReferences)))(self, @selector(commandBufferWithUnretainedReferences));
                if (buffer) hookCommandBuffer(buffer);
                return buffer;
            });
            hook(queueClass, @selector(commandBufferWithDescriptor:), ^id(id self, id descriptor) {
                id buffer = ((id (*)(id, SEL, id))original(self, @selector(commandBufferWithDescriptor:)))(self, @selector(commandBufferWithDescriptor:), descriptor);
                if (buffer) hookCommandBuffer(buffer);
                return buffer;
            });
        }
        return made;
    };
    hook(cls, @selector(newCommandQueue), ^id(id self) {
        return queue(((id (*)(id, SEL))original(self, @selector(newCommandQueue)))(self, @selector(newCommandQueue)));
    });
    hook(cls, @selector(newCommandQueueWithMaxCommandBufferCount:), ^id(id self, NSUInteger count) {
        return queue(((id (*)(id, SEL, NSUInteger))original(self, @selector(newCommandQueueWithMaxCommandBufferCount:)))(self, @selector(newCommandQueueWithMaxCommandBufferCount:), count));
    });
}

// --- Command buffers -------------------------------------------------------


static NSArray *attachments(MTLRenderPassDescriptor *pass) {
    NSMutableArray *written = [NSMutableArray array];
    for (NSUInteger index = 0; index < 8; index++) {
        MTLRenderPassColorAttachmentDescriptor *color = pass.colorAttachments[index];
        if (!color.texture) continue;
        [written addObject:@{@"role": [NSString stringWithFormat:@"color %lu", (unsigned long)index],
                             @"texture": describeTexture(color.texture),
                             @"load": @(color.loadAction), @"store": @(color.storeAction)}];
    }
    if (pass.depthAttachment.texture) {
        [written addObject:@{@"role": @"depth", @"texture": describeTexture(pass.depthAttachment.texture),
                             @"load": @(pass.depthAttachment.loadAction), @"store": @(pass.depthAttachment.storeAction)}];
    }
    return written;
}

// The last frame presented, copied: a window's own texture goes back to it
// to draw a later frame into, so it is copied while it still holds this one.
static id<MTLTexture> presented = nil;

// Copies the frame `drawable` holds into `presented`, in `commands` before
// it presents it; nil if the window's texture cannot be read.
static id<MTLTexture> copyFrame(id<MTLCommandBuffer> commands, id drawable) {
    if (![drawable respondsToSelector:@selector(texture)]) return nil;
    id<MTLTexture> texture = [(id<CAMetalDrawable>)drawable texture];
    if (!texture || texture.framebufferOnly) return nil;
    quiet = YES;
    if (!presented || presented.width != texture.width || presented.height != texture.height ||
        presented.pixelFormat != texture.pixelFormat) {
        MTLTextureDescriptor *descriptor = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:texture.pixelFormat
                                                                                               width:texture.width
                                                                                              height:texture.height
                                                                                           mipmapped:NO];
        descriptor.usage = MTLTextureUsageShaderRead;
        descriptor.storageMode = MTLStorageModePrivate;
        presented = [texture.device newTextureWithDescriptor:descriptor];
        presented.label = @"presented frame";
    }
    id<MTLBlitCommandEncoder> blit = [commands blitCommandEncoder];
    // The frame shown before, to compare with this one.
    keepBefore(blit, presented);
    [blit copyFromTexture:texture toTexture:presented];
    [blit endEncoding];
    quiet = NO;
    return presented;
}

static void hookCommandBuffer(id buffer) {
    Class cls = object_getClass(buffer);
    hook(cls, @selector(renderCommandEncoderWithDescriptor:), ^id(id self, MTLRenderPassDescriptor *pass) {
        if (!quiet) keepBeforePass(self, pass);
        id encoder = ((id (*)(id, SEL, MTLRenderPassDescriptor *))original(self, @selector(renderCommandEncoderWithDescriptor:)))(self, @selector(renderCommandEncoderWithDescriptor:), pass);
        if (encoder) {
            hookEncoder(encoder);
            record(@"render pass", @{@"encoder": ref(encoder), @"commands": ref(self), @"attachments": attachments(pass)});
        }
        return encoder;
    });
    hook(cls, @selector(computeCommandEncoder), ^id(id self) {
        id encoder = ((id (*)(id, SEL))original(self, @selector(computeCommandEncoder)))(self, @selector(computeCommandEncoder));
        if (encoder) {
            hookEncoder(encoder);
            record(@"compute pass", @{@"encoder": ref(encoder), @"commands": ref(self)});
        }
        return encoder;
    });
    hook(cls, @selector(computeCommandEncoderWithDispatchType:), ^id(id self, MTLDispatchType type) {
        id encoder = ((id (*)(id, SEL, MTLDispatchType))original(self, @selector(computeCommandEncoderWithDispatchType:)))(self, @selector(computeCommandEncoderWithDispatchType:), type);
        if (encoder) {
            hookEncoder(encoder);
            record(@"compute pass", @{@"encoder": ref(encoder), @"commands": ref(self)});
        }
        return encoder;
    });
    hook(cls, @selector(blitCommandEncoder), ^id(id self) {
        id encoder = ((id (*)(id, SEL))original(self, @selector(blitCommandEncoder)))(self, @selector(blitCommandEncoder));
        if (encoder) {
            hookEncoder(encoder);
            record(@"copy pass", @{@"encoder": ref(encoder), @"commands": ref(self)});
        }
        return encoder;
    });
    hook(cls, @selector(commit), ^(id self) {
        id commands = self;
        if (!quiet) {
            @synchronized(inflight) {
                [inflight addObject:self];
            }
        }
        [self addCompletedHandler:^(id<MTLCommandBuffer> done) {
            @synchronized(inflight) {
                [inflight removeObject:done];
            }
            record(@"completed", @{@"commands": ref(commands), @"error": done.error.localizedDescription ?: @""});
        }];
        ((void (*)(id, SEL))original(self, @selector(commit)))(self, @selector(commit));
        record(@"commit", @{@"commands": ref(self)});
    });
    hook(cls, @selector(presentDrawable:), ^(id self, id drawable) {
        id<MTLTexture> frame = copyFrame(self, drawable);
        ((void (*)(id, SEL, id))original(self, @selector(presentDrawable:)))(self, @selector(presentDrawable:), drawable);
        // The frame as presented: Vantage's copy of the drawable's texture.
        id<MTLTexture> shown = [drawable respondsToSelector:@selector(texture)] ? [(id<CAMetalDrawable>)drawable texture] : nil;
        record(@"present", frame ? @{@"commands": ref(self), @"frame": describeTexture(frame), @"drawable": ref(shown)} : @{@"commands": ref(self)});
    });
}

// --- Encoders --------------------------------------------------------------

static NSMutableDictionary<NSString *, NSNumber *> *draws = nil;

static void counted(id encoder, NSString *what) {
    @synchronized(draws) {
        NSString *key = [NSString stringWithFormat:@"%@ %@", ref(encoder), what];
        draws[key] = @(draws[key].integerValue + 1);
    }
}

// What each render encoder has bound for its draws: its pipeline and its
// vertex buffers, by index, each with its offset.
static NSMutableDictionary<NSString *, NSMutableDictionary *> *bound = nil;

static NSMutableDictionary *boundTo(id encoder) {
    NSString *key = ref(encoder);
    NSMutableDictionary *state = bound[key];
    if (!state) bound[key] = state = [@{@"pipeline": @"", @"buffers": [NSMutableDictionary dictionary]} mutableCopy];
    return state;
}

static void boundBuffer(id encoder, id buffer, NSUInteger offset, NSUInteger index) {
    if (quiet) return;
    @synchronized(bound) {
        NSString *key = [NSString stringWithFormat:@"%lu", (unsigned long)index];
        NSMutableDictionary *buffers = boundTo(encoder)[@"buffers"];
        if (buffer) buffers[key] = @[ref(buffer), @(offset)];
        else [buffers removeObjectForKey:key];
    }
}

// A draw, with what it draws from: the pipeline and vertex buffers bound.
static void drew(id encoder, NSDictionary *fields) {
    counted(encoder, @"draws");
    if (quiet) return;
    NSMutableDictionary *entry = [fields mutableCopy];
    @synchronized(bound) {
        NSMutableDictionary *state = boundTo(encoder);
        entry[@"pipeline"] = state[@"pipeline"];
        entry[@"buffers"] = [state[@"buffers"] copy];
    }
    entry[@"encoder"] = ref(encoder);
    record(@"draw", entry);
}

static void hookEncoder(id encoder) {
    Class cls = object_getClass(encoder);
    hook(cls, @selector(endEncoding), ^(id self) {
        ((void (*)(id, SEL))original(self, @selector(endEncoding)))(self, @selector(endEncoding));
        @synchronized(bound) {
            [bound removeObjectForKey:ref(self)];
        }
        NSMutableDictionary *counts = [NSMutableDictionary dictionary];
        @synchronized(draws) {
            NSString *prefix = [ref(self) stringByAppendingString:@" "];
            for (NSString *key in draws.allKeys) {
                if (![key hasPrefix:prefix]) continue;
                counts[[key substringFromIndex:prefix.length]] = draws[key];
                [draws removeObjectForKey:key];
            }
        }
        record(@"end pass", @{@"encoder": ref(self), @"counts": counts});
    });
    if ([encoder conformsToProtocol:@protocol(MTLRenderCommandEncoder)]) {
        hook(cls, @selector(setRenderPipelineState:), ^(id self, id state) {
            ((void (*)(id, SEL, id))original(self, @selector(setRenderPipelineState:)))(self, @selector(setRenderPipelineState:), state);
            if (quiet) return;
            @synchronized(bound) {
                boundTo(self)[@"pipeline"] = ref(state);
            }
        });
        hook(cls, @selector(setVertexBuffer:offset:atIndex:), ^(id self, id buffer, NSUInteger offset, NSUInteger index) {
            ((void (*)(id, SEL, id, NSUInteger, NSUInteger))original(self, @selector(setVertexBuffer:offset:atIndex:)))(self, @selector(setVertexBuffer:offset:atIndex:), buffer, offset, index);
            boundBuffer(self, buffer, offset, index);
        });
        hook(cls, @selector(setVertexBuffers:offsets:withRange:), ^(id self, const id __unsafe_unretained *buffers, const NSUInteger *offsets, NSRange range) {
            ((void (*)(id, SEL, const id __unsafe_unretained *, const NSUInteger *, NSRange))original(self, @selector(setVertexBuffers:offsets:withRange:)))(self, @selector(setVertexBuffers:offsets:withRange:), buffers, offsets, range);
            for (NSUInteger at = 0; at < range.length; at++) boundBuffer(self, buffers[at], offsets[at], range.location + at);
        });
        hook(cls, @selector(setVertexBufferOffset:atIndex:), ^(id self, NSUInteger offset, NSUInteger index) {
            ((void (*)(id, SEL, NSUInteger, NSUInteger))original(self, @selector(setVertexBufferOffset:atIndex:)))(self, @selector(setVertexBufferOffset:atIndex:), offset, index);
            if (quiet) return;
            @synchronized(bound) {
                NSMutableDictionary *buffers = boundTo(self)[@"buffers"];
                NSString *key = [NSString stringWithFormat:@"%lu", (unsigned long)index];
                if (buffers[key]) buffers[key] = @[buffers[key][0], @(offset)];
            }
        });
        hook(cls, @selector(drawPrimitives:vertexStart:vertexCount:),
             ^(id self, MTLPrimitiveType type, NSUInteger start, NSUInteger count) {
                 ((void (*)(id, SEL, MTLPrimitiveType, NSUInteger, NSUInteger))original(self, @selector(drawPrimitives:vertexStart:vertexCount:)))(self, @selector(drawPrimitives:vertexStart:vertexCount:), type, start, count);
                 drew(self, @{@"primitive": @(type), @"start": @(start), @"count": @(count), @"instances": @1});
             });
        hook(cls, @selector(drawPrimitives:vertexStart:vertexCount:instanceCount:),
             ^(id self, MTLPrimitiveType type, NSUInteger start, NSUInteger count, NSUInteger instances) {
                 ((void (*)(id, SEL, MTLPrimitiveType, NSUInteger, NSUInteger, NSUInteger))original(self, @selector(drawPrimitives:vertexStart:vertexCount:instanceCount:)))(self, @selector(drawPrimitives:vertexStart:vertexCount:instanceCount:), type, start, count, instances);
                 drew(self, @{@"primitive": @(type), @"start": @(start), @"count": @(count), @"instances": @(instances)});
             });
        hook(cls, @selector(drawPrimitives:vertexStart:vertexCount:instanceCount:baseInstance:),
             ^(id self, MTLPrimitiveType type, NSUInteger start, NSUInteger count, NSUInteger instances, NSUInteger baseInstance) {
                 ((void (*)(id, SEL, MTLPrimitiveType, NSUInteger, NSUInteger, NSUInteger, NSUInteger))original(self, @selector(drawPrimitives:vertexStart:vertexCount:instanceCount:baseInstance:)))(self, @selector(drawPrimitives:vertexStart:vertexCount:instanceCount:baseInstance:), type, start, count, instances, baseInstance);
                 drew(self, @{@"primitive": @(type), @"start": @(start), @"count": @(count), @"instances": @(instances)});
             });
        hook(cls, @selector(drawIndexedPrimitives:indexCount:indexType:indexBuffer:indexBufferOffset:),
             ^(id self, MTLPrimitiveType type, NSUInteger count, MTLIndexType indexType, id indices, NSUInteger offset) {
                 ((void (*)(id, SEL, MTLPrimitiveType, NSUInteger, MTLIndexType, id, NSUInteger))original(self, @selector(drawIndexedPrimitives:indexCount:indexType:indexBuffer:indexBufferOffset:)))(self, @selector(drawIndexedPrimitives:indexCount:indexType:indexBuffer:indexBufferOffset:), type, count, indexType, indices, offset);
                 drew(self, @{@"primitive": @(type), @"count": @(count), @"indexType": @(indexType), @"indices": ref(indices), @"indexOffset": @(offset), @"instances": @1, @"baseVertex": @0});
             });
        hook(cls, @selector(drawIndexedPrimitives:indexCount:indexType:indexBuffer:indexBufferOffset:instanceCount:),
             ^(id self, MTLPrimitiveType type, NSUInteger count, MTLIndexType indexType, id indices, NSUInteger offset, NSUInteger instances) {
                 ((void (*)(id, SEL, MTLPrimitiveType, NSUInteger, MTLIndexType, id, NSUInteger, NSUInteger))original(self, @selector(drawIndexedPrimitives:indexCount:indexType:indexBuffer:indexBufferOffset:instanceCount:)))(self, @selector(drawIndexedPrimitives:indexCount:indexType:indexBuffer:indexBufferOffset:instanceCount:), type, count,
                     indexType, indices, offset, instances);
                 drew(self, @{@"primitive": @(type), @"count": @(count), @"indexType": @(indexType), @"indices": ref(indices), @"indexOffset": @(offset), @"instances": @(instances), @"baseVertex": @0});
             });
        hook(cls, @selector(drawIndexedPrimitives:indexCount:indexType:indexBuffer:indexBufferOffset:instanceCount:baseVertex:baseInstance:),
             ^(id self, MTLPrimitiveType type, NSUInteger count, MTLIndexType indexType, id indices, NSUInteger offset, NSUInteger instances, NSInteger baseVertex, NSUInteger baseInstance) {
                 ((void (*)(id, SEL, MTLPrimitiveType, NSUInteger, MTLIndexType, id, NSUInteger, NSUInteger, NSInteger, NSUInteger))original(self, @selector(drawIndexedPrimitives:indexCount:indexType:indexBuffer:indexBufferOffset:instanceCount:baseVertex:baseInstance:)))(self, @selector(drawIndexedPrimitives:indexCount:indexType:indexBuffer:indexBufferOffset:instanceCount:baseVertex:baseInstance:), type, count,
                     indexType, indices, offset, instances, baseVertex, baseInstance);
                 drew(self, @{@"primitive": @(type), @"count": @(count), @"indexType": @(indexType), @"indices": ref(indices), @"indexOffset": @(offset), @"instances": @(instances), @"baseVertex": @(baseVertex)});
             });
    } else if ([encoder conformsToProtocol:@protocol(MTLComputeCommandEncoder)]) {
        // What a compute pass is given it may write: Metal does not say which.
        hook(cls, @selector(setBuffer:offset:atIndex:), ^(id self, id buffer, NSUInteger offset, NSUInteger index) {
            ((void (*)(id, SEL, id, NSUInteger, NSUInteger))original(self, @selector(setBuffer:offset:atIndex:)))(self, @selector(setBuffer:offset:atIndex:), buffer, offset, index);
            if (buffer) record(@"bind", @{@"encoder": ref(self), @"id": ref(buffer)});
        });
        hook(cls, @selector(setTexture:atIndex:), ^(id self, id texture, NSUInteger index) {
            ((void (*)(id, SEL, id, NSUInteger))original(self, @selector(setTexture:atIndex:)))(self, @selector(setTexture:atIndex:), texture, index);
            if (texture) record(@"bind", @{@"encoder": ref(self), @"id": ref(texture)});
        });
        hook(cls, @selector(dispatchThreadgroups:threadsPerThreadgroup:), ^(id self, MTLSize groups, MTLSize threads) {
            ((void (*)(id, SEL, MTLSize, MTLSize))original(self, @selector(dispatchThreadgroups:threadsPerThreadgroup:)))(self, @selector(dispatchThreadgroups:threadsPerThreadgroup:), groups, threads);
            counted(self, @"dispatches");
        });
        hook(cls, @selector(dispatchThreads:threadsPerThreadgroup:), ^(id self, MTLSize grid, MTLSize threads) {
            ((void (*)(id, SEL, MTLSize, MTLSize))original(self, @selector(dispatchThreads:threadsPerThreadgroup:)))(self, @selector(dispatchThreads:threadsPerThreadgroup:), grid, threads);
            counted(self, @"dispatches");
        });
    } else if ([encoder conformsToProtocol:@protocol(MTLBlitCommandEncoder)]) {
        hook(cls, @selector(fillBuffer:range:value:), ^(id self, id buffer, NSRange range, uint8_t value) {
            if (!quiet) keepBeforeBuffer(self, buffer);
            ((void (*)(id, SEL, id, NSRange, uint8_t))original(self, @selector(fillBuffer:range:value:)))(self, @selector(fillBuffer:range:value:), buffer, range, value);
            record(@"fill", @{@"encoder": ref(self), @"to": ref(buffer), @"bytes": @(range.length)});
        });
        hook(cls, @selector(copyFromTexture:sourceSlice:sourceLevel:sourceOrigin:sourceSize:toBuffer:destinationOffset:destinationBytesPerRow:destinationBytesPerImage:),
             ^(id self, id source, NSUInteger slice, NSUInteger level, MTLOrigin origin, MTLSize size, id buffer, NSUInteger offset,
               NSUInteger perRow, NSUInteger perImage) {
                 if (!quiet) keepBeforeBuffer(self, buffer);
                 ((void (*)(id, SEL, id, NSUInteger, NSUInteger, MTLOrigin, MTLSize, id, NSUInteger, NSUInteger, NSUInteger))original(self, @selector(copyFromTexture:sourceSlice:sourceLevel:sourceOrigin:sourceSize:toBuffer:destinationOffset:destinationBytesPerRow:destinationBytesPerImage:)))(self, @selector(copyFromTexture:sourceSlice:sourceLevel:sourceOrigin:sourceSize:toBuffer:destinationOffset:destinationBytesPerRow:destinationBytesPerImage:),
                     source, slice, level, origin, size, buffer, offset, perRow, perImage);
                 record(@"copy", @{@"encoder": ref(self), @"from": ref(source), @"to": ref(buffer),
                                   @"width": @(size.width), @"height": @(size.height)});
             });
        hook(cls, @selector(copyFromBuffer:sourceOffset:toBuffer:destinationOffset:size:),
             ^(id self, id source, NSUInteger sourceOffset, id destination, NSUInteger destinationOffset, NSUInteger size) {
                 if (!quiet) keepBeforeBuffer(self, destination);
                 ((void (*)(id, SEL, id, NSUInteger, id, NSUInteger, NSUInteger))original(self, @selector(copyFromBuffer:sourceOffset:toBuffer:destinationOffset:size:)))(self, @selector(copyFromBuffer:sourceOffset:toBuffer:destinationOffset:size:), source, sourceOffset, destination, destinationOffset, size);
                 record(@"copy", @{@"encoder": ref(self), @"from": ref(source), @"to": ref(destination), @"bytes": @(size),
                                   @"fromOffset": @(sourceOffset), @"toOffset": @(destinationOffset)});
             });
        hook(cls, @selector(copyFromBuffer:sourceOffset:sourceBytesPerRow:sourceBytesPerImage:sourceSize:toTexture:destinationSlice:destinationLevel:destinationOrigin:),
             ^(id self, id source, NSUInteger offset, NSUInteger perRow, NSUInteger perImage, MTLSize size, id texture, NSUInteger slice,
               NSUInteger level, MTLOrigin origin) {
                 if (!quiet) keepBefore(self, texture);
                 ((void (*)(id, SEL, id, NSUInteger, NSUInteger, NSUInteger, MTLSize, id, NSUInteger, NSUInteger, MTLOrigin))original(self, @selector(copyFromBuffer:sourceOffset:sourceBytesPerRow:sourceBytesPerImage:sourceSize:toTexture:destinationSlice:destinationLevel:destinationOrigin:)))(self, @selector(copyFromBuffer:sourceOffset:sourceBytesPerRow:sourceBytesPerImage:sourceSize:toTexture:destinationSlice:destinationLevel:destinationOrigin:),
                     source, offset, perRow, perImage, size, texture, slice, level, origin);
                 record(@"copy", @{@"encoder": ref(self), @"from": ref(source), @"to": ref(texture),
                                   @"width": @(size.width), @"height": @(size.height)});
             });
        hook(cls, @selector(copyFromTexture:sourceSlice:sourceLevel:sourceOrigin:sourceSize:toTexture:destinationSlice:destinationLevel:destinationOrigin:),
             ^(id self, id source, NSUInteger sourceSlice, NSUInteger sourceLevel, MTLOrigin sourceOrigin, MTLSize size, id destination,
               NSUInteger destinationSlice, NSUInteger destinationLevel, MTLOrigin destinationOrigin) {
                 if (!quiet) keepBefore(self, destination);
                 ((void (*)(id, SEL, id, NSUInteger, NSUInteger, MTLOrigin, MTLSize, id, NSUInteger, NSUInteger, MTLOrigin))original(self, @selector(copyFromTexture:sourceSlice:sourceLevel:sourceOrigin:sourceSize:toTexture:destinationSlice:destinationLevel:destinationOrigin:)))(self, @selector(copyFromTexture:sourceSlice:sourceLevel:sourceOrigin:sourceSize:toTexture:destinationSlice:destinationLevel:destinationOrigin:),
                     source, sourceSlice, sourceLevel, sourceOrigin, size, destination, destinationSlice, destinationLevel, destinationOrigin);
                 record(@"copy", @{@"encoder": ref(self), @"from": ref(source), @"to": ref(destination),
                                   @"width": @(size.width), @"height": @(size.height)});
             });
    }
}

// --- Snapshots ---------------------------------------------------------------

// Copies level 0 of `texture` into `vantage_metal_pixels`, waiting for the GPU,
// and returns how many bytes there are per row; 0 if it cannot be read (a
// drawable the program only renders to, or no queue yet).
__attribute__((visibility("default"))) size_t vantage_metal_snapshot(uintptr_t address) {
    id<MTLTexture> texture = (__bridge id<MTLTexture>)(void *)address;
    if (!texture || !snapshot_queue || texture.framebufferOnly) return 0;
    waitForProgram();
    NSUInteger width = texture.width, height = texture.height;
    // Up to 16 bytes a pixel covers the usual colour and depth formats.
    NSUInteger perPixel = 16;
    switch (texture.pixelFormat) {
        case MTLPixelFormatRGBA8Unorm:
        case MTLPixelFormatRGBA8Unorm_sRGB:
        case MTLPixelFormatBGRA8Unorm:
        case MTLPixelFormatBGRA8Unorm_sRGB:
        case MTLPixelFormatDepth32Float:
        case MTLPixelFormatR32Float:
            perPixel = 4;
            break;
        case MTLPixelFormatRGBA16Float:
            perPixel = 8;
            break;
        default:
            break;
    }
    NSUInteger perRow = width * perPixel;
    quiet = YES;
    id<MTLBuffer> copy = [snapshot_queue.device newBufferWithLength:perRow * height options:MTLResourceStorageModeShared];
    id<MTLCommandBuffer> commands = [snapshot_queue commandBuffer];
    id<MTLBlitCommandEncoder> blit = [commands blitCommandEncoder];
    [blit copyFromTexture:texture sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0, 0, 0) sourceSize:MTLSizeMake(width, height, 1)
                 toBuffer:copy destinationOffset:0 destinationBytesPerRow:perRow destinationBytesPerImage:perRow * height];
    [blit endEncoding];
    [commands commit];
    [commands waitUntilCompleted];
    quiet = NO;
    if (commands.error) return 0;
    free(vantage_metal_pixels);
    vantage_metal_pixels = malloc(perRow * height);
    memcpy(vantage_metal_pixels, copy.contents, perRow * height);
    vantage_metal_pixels_length = perRow * height;
    return perRow;
}

// The size of the last thumbnail.
__attribute__((visibility("default"))) size_t vantage_metal_thumbnail_width = 0;
__attribute__((visibility("default"))) size_t vantage_metal_thumbnail_height = 0;

// A small copy of `texture`, at most `longest` pixels on its longer side, in
// `vantage_metal_pixels` (each pixel picked from the full image, in the same
// format), so the debugger reads a few kilobytes, not the whole image;
// returns its bytes per row, 0 if the texture cannot be read.
__attribute__((visibility("default"))) size_t vantage_metal_thumbnail(uintptr_t address, size_t longest) {
    id<MTLTexture> texture = (__bridge id<MTLTexture>)(void *)address;
    size_t perRow = vantage_metal_snapshot(address);
    if (!perRow || !longest) return 0;
    NSUInteger width = texture.width, height = texture.height;
    NSUInteger perPixel = perRow / width;
    double scale = (double)longest / (double)MAX(width, height);
    if (scale > 1) scale = 1;
    NSUInteger small_width = MAX((NSUInteger)1, (NSUInteger)(width * scale));
    NSUInteger small_height = MAX((NSUInteger)1, (NSUInteger)(height * scale));
    NSUInteger small_row = small_width * perPixel;
    uint8_t *small = malloc(small_row * small_height);
    const uint8_t *full = vantage_metal_pixels;
    for (NSUInteger y = 0; y < small_height; y++) {
        NSUInteger from_y = y * height / small_height;
        for (NSUInteger x = 0; x < small_width; x++) {
            NSUInteger from_x = x * width / small_width;
            memcpy(small + y * small_row + x * perPixel, full + from_y * perRow + from_x * perPixel, perPixel);
        }
    }
    free(vantage_metal_pixels);
    vantage_metal_pixels = small;
    vantage_metal_pixels_length = small_row * small_height;
    vantage_metal_thumbnail_width = small_width;
    vantage_metal_thumbnail_height = small_height;
    return small_row;
}

// Copies `buffer`'s bytes into `vantage_metal_pixels`, waiting for the GPU,
// and returns how many there are; 0 if it cannot be read.
__attribute__((visibility("default"))) size_t vantage_metal_buffer_snapshot(uintptr_t address) {
    id<MTLBuffer> buffer = (__bridge id<MTLBuffer>)(void *)address;
    if (!buffer || !snapshot_queue || buffer.length > MAX_READ_BYTES) return 0;
    waitForProgram();
    NSUInteger length = buffer.length;
    id<MTLBuffer> readable = buffer;
    if (buffer.storageMode == MTLStorageModePrivate) {
        quiet = YES;
        readable = [snapshot_queue.device newBufferWithLength:length options:MTLResourceStorageModeShared];
        id<MTLCommandBuffer> commands = [snapshot_queue commandBuffer];
        id<MTLBlitCommandEncoder> blit = [commands blitCommandEncoder];
        [blit copyFromBuffer:buffer sourceOffset:0 toBuffer:readable destinationOffset:0 size:length];
        [blit endEncoding];
        [commands commit];
        [commands waitUntilCompleted];
        quiet = NO;
        if (commands.error) return 0;
    }
    free(vantage_metal_pixels);
    vantage_metal_pixels = malloc(length);
    memcpy(vantage_metal_pixels, readable.contents, length);
    vantage_metal_pixels_length = length;
    return length;
}

// A window's Metal layer hands out textures that can only be drawn into
// (framebufferOnly), which no one can read back; while debugging, it never
// does, so frames can be seen.
static void hookLayers(void) {
    hook([CAMetalLayer class], @selector(setFramebufferOnly:), ^(id self, BOOL only) {
        ((void (*)(id, SEL, BOOL))original(self, @selector(setFramebufferOnly:)))(self, @selector(setFramebufferOnly:), NO);
    });
    hook([CAMetalLayer class], @selector(nextDrawable), ^id(id self) {
        if ([self framebufferOnly]) {
            ((void (*)(id, SEL, BOOL))original(self, @selector(setFramebufferOnly:)))(self, @selector(setFramebufferOnly:), NO);
        }
        id drawable = ((id (*)(id, SEL))original(self, @selector(nextDrawable)))(self, @selector(nextDrawable));
        // The window's texture for the next frame: the system makes it, not
        // the program, so it is logged here, with where the program asked.
        if (drawable && !quiet) record(@"drawable", made(describeTexture([(id<CAMetalDrawable>)drawable texture])));
        return drawable;
    });
}

__attribute__((constructor)) static void start(void) {
    hooked = [NSMutableSet set];
    befores = [NSMutableDictionary dictionary];
    inflight = [NSMutableSet set];
    draws = [NSMutableDictionary dictionary];
    bound = [NSMutableDictionary dictionary];
    libraryInputs = [NSMutableDictionary dictionary];
    inputNames = [NSMutableDictionary dictionary];
    hookLayers();
    @autoreleasepool {
        // Every device the program can get: the default, and the others.
        id<MTLDevice> device = MTLCreateSystemDefaultDevice();
        if (device) hookDevice(device);
        for (id<MTLDevice> other in MTLCopyAllDevices()) hookDevice(other);
        record(@"loaded", @{@"device": device.name ?: @""});
    }
}
